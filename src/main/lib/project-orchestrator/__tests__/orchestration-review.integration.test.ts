/**
 * Review fixes of the parallel orchestration, against a real SQLite database
 * with a fake engine: dependency merge once per task (also after a failed
 * start), reversible dependency failures, local-server slots by endpoint,
 * parked questions holding no slot, queue positions per engine, critical-path
 * order, messages to queued tasks, retry of queued and blocked tasks, and the
 * restart pass waiting for the usage readings.
 * better-sqlite3 is built for Electron, so run this file with `npm test`.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ dir: "" }))
const merges = vi.hoisted(() => ({ calls: [] as string[] }))

// Local models: two connections (and an alias) on one server share a slot; another server is its own.
vi.mock("../slot-key", () => ({
  slotKeyOf: (provider: string) =>
    provider === "acp:local-a" || provider === "acp:local-a-alias" ? "local:llm-a:8080" : provider.startsWith("acp:local-") ? `local:${provider}:8080` : provider,
}))
vi.mock("../git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../git")>()),
  mergeDependencyWork: async (cwd: string) => {
    merges.calls.push(cwd)
    return { merged: ["prerequisite"], failed: [], autoCommitted: [], uncommitted: [], withoutBranch: [] }
  },
}))

vi.mock("electron", () => ({
  BrowserWindow: { getAllWindows: () => [], fromId: () => null },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => "" },
}))

// A local model connection exists only in the owner's secrets; the scheduling does not need it.
vi.mock("../../custom-acp-agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../custom-acp-agents")>()),
  resolveCustomAcpAgent: () => ({}),
}))

vi.mock("../../db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../db")>()
  const Database = (await import("better-sqlite3")).default
  const { drizzle } = await import("drizzle-orm/better-sqlite3")
  const { migrateDatabase, REPO_MIGRATIONS_DIR } = await import("../../db/migrate")
  const { registerSqliteFunctions } = await import("../../db/sqlite")
  const schema = await import("../../db/schema")
  let sqlite: InstanceType<typeof Database> | null = null
  let db: ReturnType<typeof drizzle<typeof schema>> | null = null
  const open = () => {
    if (db) return db
    sqlite = new Database(join(state.dir, "agents.db"))
    sqlite.pragma("foreign_keys = ON")
    registerSqliteFunctions(sqlite)
    db = drizzle(sqlite, { schema })
    migrateDatabase(db, REPO_MIGRATIONS_DIR)
    return db
  }
  return {
    ...actual,
    getDatabase: () => open(),
    getSqlite: () => { open(); return sqlite! },
    isDatabaseOpen: () => Boolean(sqlite?.open),
  }
})

import { eq } from "drizzle-orm"
import { chats, getDatabase, projects, subChats } from "../../db"
import { createProjectTask, ensureProjectChat, getTask, getTaskByChat, updateTask } from "../repository"
import { ProjectTaskRunner, type EngineTurnHandle, type EngineTurnInput } from "../runner"
import { registerHeadroomSource, withinTimeout, whenHeadroomSourceReady, type EngineHeadroom } from "../concurrency"
import { installRuntime } from "../../../runtime"
import { createTestRuntime } from "../../../runtime/testing"

let projectId = ""
let orchestratorChatId = ""
let counter = 0

async function fakeCreateWorkspace(input: any, context: any) {
  const db = getDatabase()
  const chat = db.insert(chats)
    .values({ id: context.workspaceId, name: input.name, projectId: input.projectId, kind: "workspace", worktreePath: state.dir })
    .returning().get()
  const sub = db.insert(subChats)
    .values({ chatId: chat.id, mode: input.mode, messages: JSON.stringify([{ id: "m1", role: "user", parts: [{ type: "text", text: input.initialMessage }] }]) })
    .returning().get()
  return { ...chat, subChats: [sub] } as any
}

interface Spec { title: string; provider?: string; scopePaths?: string[]; dependsOn?: string[]; mode?: "plan" | "agent" }
async function make(spec: Spec) {
  counter += 1
  return createProjectTask({
    orchestratorChatId,
    title: spec.title,
    brief: { objective: spec.title, inputFiles: [], constraints: [], successCriteria: [] },
    scopePaths: spec.scopePaths ?? [],
    provider: (spec.provider ?? "kimi") as any,
    idempotencyKey: `k${counter}-${spec.title}`,
    dependsOn: spec.dependsOn,
    mode: spec.mode,
  }, { createWorkspace: fakeCreateWorkspace as any })
}

/** A fake engine whose turns stay open until `finish` settles them. */
function controlledEngine() {
  const started: string[] = []
  const gates = new Map<string, (outcome: { failed: boolean; errorText: string | null }) => void>()
  const turns: EngineTurnInput[] = []
  const chatOfTitle = new Map<string, string>()
  let reports = 0
  const startTurn = async (input: EngineTurnInput): Promise<EngineTurnHandle> => {
    if (input.chatId === orchestratorChatId) return { done: Promise.resolve({ failed: false, errorText: null }), cancel: () => {} }
    const title = getDatabase().select().from(chats).where(eq(chats.id, input.chatId)).get()!.name ?? ""
    started.push(title)
    turns.push(input)
    chatOfTitle.set(title, input.chatId)
    return {
      done: new Promise((resolve) => { gates.set(title, resolve) }),
      cancel: () => gates.get(title)?.({ failed: true, errorText: "Cancelled" }),
    }
  }
  return {
    startTurn, started, turns,
    // A turn that succeeds delivers its report, as a real agent does (without one the task is parked, not done).
    finish: (title: string, failed = false) => {
      const task = failed ? null : getTaskByChat(chatOfTitle.get(title) ?? "")
      if (task) updateTask(task.id, { report: { status: "completed", summary: `finished ${title} #${(reports += 1)}`, filesChanged: [], tests: [], nextSteps: [] } })
      gates.get(title)?.({ failed, errorText: failed ? "boom" : null })
    },
  }
}

async function waitFor<T>(read: () => T, ok: (v: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = read()
    if (ok(value)) return value
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out; last value: ${JSON.stringify(value)}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}
const settle = () => new Promise((r) => setTimeout(r, 60))
const statusOf = (id: string) => getTask(id)?.status

function newRunner(engine: ReturnType<typeof controlledEngine>, options: { limit?: number; headroom?: Map<string, EngineHeadroom> } = {}) {
  return new ProjectTaskRunner({
    startTurn: engine.startTurn,
    isStreaming: async () => false,
    projectLimit: () => options.limit ?? 8,
    loadHeadroom: async () => options.headroom ?? new Map(),
  })
}

beforeAll(() => {
  if (!process.versions.electron) return
  state.dir = mkdtempSync(join(tmpdir(), "gora-parallel-"))
  installRuntime(createTestRuntime({ profileRoot: state.dir }))
  const db = getDatabase()
  projectId = db.insert(projects).values({ name: "Parallel", path: state.dir }).returning().get().id
  orchestratorChatId = ensureProjectChat(projectId, { provider: "codex", model: "gpt-5.3-codex/high" }).chat.id
})

afterAll(() => {
  if (!state.dir) return
  rmSync(state.dir, { recursive: true, force: true })
})


describe.skipIf(!process.versions.electron)("orchestration review fixes (fake engine, real SQLite)", () => {
  it("merges the prerequisites into a dependent's worktree on the retry after a start that failed before the merge, once", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine)
    const prerequisite = (await make({ title: "merge-pre" })).task
    const dependent = (await make({ title: "merge-dep", dependsOn: [prerequisite.id] })).task
    // A worktree of its own, so the dependency merge applies.
    getDatabase().update(chats).set({ worktreePath: join(state.dir, "wt-merge-dep") }).where(eq(chats.id, dependent.taskChatId)).run()
    updateTask(prerequisite.id, { status: "done" })
    // The first start dies before the merge (the model was dropped), after startedAt was written.
    vi.spyOn(runner, "ensureTaskModel").mockRejectedValueOnce(new Error("model dropped"))
    runner.enqueue(dependent.id)
    await waitFor(() => statusOf(dependent.id), (s) => s === "failed")
    expect(getTask(dependent.id)!.startedAt).not.toBeNull()
    expect(merges.calls).toEqual([])
    await runner.retryTask(dependent.id)
    await waitFor(() => engine.started.includes("merge-dep"), Boolean)
    expect(merges.calls).toEqual([join(state.dir, "wt-merge-dep")])
    expect(engine.turns.at(-1)!.prompt).toContain("The finished work of the tasks you depend on was merged")
    // A follow-up in the same task does not merge again.
    await runner.sendToTask(dependent.id, "one more thing", "after_turn")
    engine.finish("merge-dep")
    await waitFor(() => engine.turns.filter((t) => t.chatId === dependent.taskChatId).length, (n) => n === 2)
    expect(merges.calls.length).toBe(1)
    engine.finish("merge-dep")
    await waitFor(() => statusOf(dependent.id), (s) => s === "done")
  })

  it("holds dependents of a cancelled prerequisite down the chain (queued, not failed), and they continue when it is reopened", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine)
    const root = (await make({ title: "revive-root" })).task
    const middle = (await make({ title: "revive-middle", dependsOn: [root.id] })).task
    const leaf = (await make({ title: "revive-leaf", dependsOn: [middle.id] })).task
    for (const task of [root, middle, leaf]) runner.enqueue(task.id)
    await waitFor(() => engine.started.includes("revive-root"), Boolean)
    await runner.cancelTask(root.id)
    await runner.whenIdle()
    expect([statusOf(middle.id), statusOf(leaf.id)]).toEqual(["queued", "queued"])
    expect(await runner.queueInfo(middle.id)).toMatchObject({ held: true })
    await runner.retryTask(root.id, undefined, { reopenCancelled: true })
    expect([statusOf(middle.id), statusOf(leaf.id)]).toEqual(["queued", "queued"])
    await waitFor(() => engine.started.filter((t) => t === "revive-root").length, (n) => n === 2)
    engine.finish("revive-root")
    await waitFor(() => engine.started.includes("revive-middle"), Boolean)
    engine.finish("revive-middle")
    await waitFor(() => engine.started.includes("revive-leaf"), Boolean)
    engine.finish("revive-leaf")
    await waitFor(() => statusOf(leaf.id), (s) => s === "done")
  })

  it("does not fail dependents while the prerequisite continues with a queued follow-up after a failed turn", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine)
    const root = (await make({ title: "gap-root" })).task
    const child = (await make({ title: "gap-child", dependsOn: [root.id] })).task
    runner.enqueue(root.id)
    runner.enqueue(child.id)
    await waitFor(() => engine.started.includes("gap-root"), Boolean)
    await runner.sendToTask(root.id, "then do this", "after_turn")
    engine.finish("gap-root", true)
    await waitFor(() => engine.turns.filter((t) => t.chatId === root.taskChatId).length, (n) => n === 2)
    runner.enqueueQueued()
    await settle()
    expect(statusOf(child.id)).toBe("queued")
    engine.finish("gap-root")
    await waitFor(() => engine.started.includes("gap-child"), Boolean)
    engine.finish("gap-child")
    await waitFor(() => statusOf(child.id), (s) => s === "done")
  })

  it("shares one local server slot between connections and aliases that point at it, not between different servers", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine, { limit: 50 })
    const first = (await make({ title: "ep-first", provider: "acp:local-a" })).task
    const aliased = (await make({ title: "ep-alias", provider: "acp:local-a-alias" })).task
    const elsewhere = (await make({ title: "ep-else", provider: "acp:local-b" })).task
    for (const task of [first, aliased, elsewhere]) runner.enqueue(task.id)
    await waitFor(() => engine.started.filter((t) => t.startsWith("ep-")).length, (n) => n === 2)
    await settle()
    expect(engine.started).toEqual(expect.arrayContaining(["ep-first", "ep-else"]))
    expect(statusOf(aliased.id)).toBe("queued")
    expect((await runner.queueInfo(aliased.id))!.reason).toContain("all projects and subagents share this local server")
    engine.finish("ep-first")
    await waitFor(() => engine.started.includes("ep-alias"), Boolean)
    engine.finish("ep-alias"); engine.finish("ep-else")
    await waitFor(() => [first, aliased, elsewhere].map((t) => statusOf(t.id)), (all) => all.every((s) => s === "done"))
  })

  it("lets a task parked on the owner's question give up its slot, and counts engine slots per project", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine, { limit: 1 })
    const asking = (await make({ title: "park-asking" })).task
    const behind = (await make({ title: "park-behind" })).task
    runner.enqueue(asking.id)
    await waitFor(() => engine.started.includes("park-asking"), Boolean)
    runner.enqueue(behind.id)
    await settle()
    expect(statusOf(behind.id)).toBe("queued")
    engine.turns.find((t) => t.chatId === asking.taskChatId)!.onChunk!({ type: "ask-user-question", toolUseId: "q1", questions: [] })
    await waitFor(() => engine.started.includes("park-behind"), Boolean)
    // Another project's task on the same engine does not eat this project's engine slots.
    const other = getDatabase().insert(projects).values({ name: "Other", path: join(state.dir, "other") }).returning().get()
    const otherChat = ensureProjectChat(other.id, { provider: "codex", model: "gpt-5.3-codex/high" }).chat.id
    const foreign = await createProjectTask({
      orchestratorChatId: otherChat, title: "park-foreign",
      brief: { objective: "x", inputFiles: [], constraints: [], successCriteria: [] }, scopePaths: [], provider: "kimi" as any,
      idempotencyKey: `k-foreign-${counter++}`,
    }, { createWorkspace: fakeCreateWorkspace as any })
    runner.enqueue(foreign.task.id)
    await waitFor(() => engine.started.includes("park-foreign"), Boolean)
    for (const title of ["park-asking", "park-behind", "park-foreign"]) engine.finish(title)
  })

  it("shows a queued task its place among the tasks waiting for the same engine", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine, { limit: 8, headroom: new Map([["claude-code", { limited: false, usedPercent: 99 }]]) })
    const busy = (await make({ title: "pos-busy", provider: "claude-code" })).task
    runner.enqueue(busy.id)
    await waitFor(() => engine.started.includes("pos-busy"), Boolean)
    const localA = (await make({ title: "pos-local-1", provider: "acp:local-b" })).task
    const localB = (await make({ title: "pos-local-2", provider: "acp:local-b" })).task
    const claudeQueued = (await make({ title: "pos-claude", provider: "claude-code" })).task
    for (const task of [localA, localB, claudeQueued]) runner.enqueue(task.id)
    await waitFor(() => engine.started.includes("pos-local-1"), Boolean)
    await settle()
    // pos-local-2 waits behind pos-local-1 for the local server; pos-claude waits only for claude-code: place 1, not 3.
    expect((await runner.queueInfo(claudeQueued.id))!.position).toBe(1)
    expect((await runner.queueInfo(localB.id))!.position).toBe(1)
    for (const title of ["pos-busy", "pos-local-1"]) engine.finish(title)
    await waitFor(() => engine.started.includes("pos-claude") || engine.started.includes("pos-local-2"), Boolean)
    for (const title of ["pos-claude", "pos-local-2"]) { await waitFor(() => engine.started.includes(title), Boolean); engine.finish(title) }
  })

  it("starts the task with the most work waiting behind it before one nothing waits for", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine, { limit: 1 })
    const blocker = (await make({ title: "crit-blocker" })).task
    runner.enqueue(blocker.id)
    await waitFor(() => engine.started.includes("crit-blocker"), Boolean)
    const research = (await make({ title: "crit-research", mode: "plan" })).task
    const parser = (await make({ title: "crit-parser" })).task
    const api = (await make({ title: "crit-api", dependsOn: [parser.id] })).task
    const ui = (await make({ title: "crit-ui", dependsOn: [parser.id] })).task
    for (const task of [research, parser, api, ui]) runner.enqueue(task.id)
    await settle()
    engine.finish("crit-blocker")
    await waitFor(() => engine.started.length, (n) => n >= 2)
    // The research was queued first, but the parser has two tasks behind it.
    expect(engine.started[1]).toBe("crit-parser")
    engine.finish("crit-parser")
    // One slot: whichever of the remaining three starts is finished before the next can.
    for (let n = 3; n <= 5; n++) {
      await waitFor(() => engine.started.length, (count) => count >= n)
      engine.finish(engine.started[n - 1]!)
    }
    await waitFor(() => [research, parser, api, ui].map((t) => statusOf(t.id)), (all) => all.every((s) => s === "done"))
  })

  it("does not start a queued task on a message while it waits for a prerequisite or a slot: the message is stored for its first turn", async () => {
    const engine = controlledEngine()
    const runner = newRunner(engine, { limit: 1 })
    const root = (await make({ title: "send-root" })).task
    const dependent = (await make({ title: "send-dependent", dependsOn: [root.id] })).task
    runner.enqueue(root.id)
    await waitFor(() => engine.started.includes("send-root"), Boolean)
    runner.enqueue(dependent.id)
    const stored = await runner.sendToTask(dependent.id, "start now")
    expect(stored.delivery).toMatchObject({ mode: "stored_until_start", queued: true })
    expect(stored.delivery!.note).toContain('it waits for "send-root"')
    expect(engine.started).not.toContain("send-dependent")
    const plain = (await make({ title: "send-plain" })).task
    runner.enqueue(plain.id)
    expect((await runner.sendToTask(plain.id, "start now")).delivery).toMatchObject({ mode: "stored_until_start" })
    engine.finish("send-root")
    await waitFor(() => engine.started.includes("send-dependent") || engine.started.includes("send-plain"), Boolean)
    for (const title of ["send-dependent", "send-plain"]) { await waitFor(() => engine.started.includes(title), Boolean); engine.finish(title) }
  })

  it("moves a queued task stuck behind a limited engine to another engine with retry, and reports a long wait once", async () => {
    const engine = controlledEngine()
    const headroom = new Map<string, EngineHeadroom>([["codex", { limited: true, usedPercent: 100 }]])
    const runner = newRunner(engine, { headroom })
    const notices: string[] = []
    vi.spyOn(runner, "notifyOrchestrator").mockImplementation((_chat, update) => { notices.push(update) })
    const stuck = (await make({ title: "move-stuck", provider: "codex" })).task
    const behind = (await make({ title: "move-behind", dependsOn: [stuck.id] })).task
    runner.enqueue(stuck.id)
    runner.enqueue(behind.id)
    await settle()
    expect(statusOf(stuck.id)).toBe("queued")
    ;(runner as any).limitedSince.set(stuck.id, { since: Date.now() - 6 * 60_000, notified: false })
    runner.enqueueQueued()
    await waitFor(() => notices.length, (n) => n >= 1)
    expect(notices[0]).toContain("move-stuck")
    expect(notices[0]).toContain("action=retry")
    runner.enqueueQueued()
    await settle()
    expect(notices.length).toBe(1)
    // Another engine for the queued task: it runs, and its dependent follows.
    await runner.retryTask(stuck.id, { provider: "kimi", model: null })
    await waitFor(() => engine.started.includes("move-stuck"), Boolean)
    engine.finish("move-stuck")
    await waitFor(() => engine.started.includes("move-behind"), Boolean)
    engine.finish("move-behind")
    await waitFor(() => statusOf(behind.id), (s) => s === "done")
  })

  it("does not order a writing task behind one parked on the owner's answer", async () => {
    const writerA = await make({ title: "park-scope-a", scopePaths: ["pkg/core"] })
    updateTask(writerA.task.id, { status: "needs_input" })
    const writerB = await make({ title: "park-scope-b", scopePaths: ["pkg/core/x.ts"] })
    expect(writerB.scopeWarnings.map((o) => o.taskId)).toEqual([writerA.task.id])
    expect(writerB.implicitDependsOn).toEqual([])
    expect(getTask(writerB.task.id)!.dependsOn).toEqual([])
  })

  it("the restart pass waits for the usage-limits runtime before it schedules, so a limited engine gets nothing", async () => {
    const engine = controlledEngine()
    const runner = new ProjectTaskRunner({ startTurn: engine.startTurn, isStreaming: async () => false, projectLimit: () => 8 })
    registerHeadroomSource(null)
    const task = (await make({ title: "gate-codex", provider: "codex" })).task
    ;(runner as any).startupGate = whenHeadroomSourceReady(10_000)
    runner.enqueue(task.id)
    await settle()
    expect(engine.started).not.toContain("gate-codex")
    // The runtime registers its readings, and codex is limited: the held task stays queued.
    registerHeadroomSource(async () => new Map([["codex", { limited: true, usedPercent: 100 }]]))
    await settle()
    await settle()
    expect(engine.started).not.toContain("gate-codex")
    expect(statusOf(task.id)).toBe("queued")
    registerHeadroomSource(async () => new Map())
    runner.enqueueQueued()
    await waitFor(() => engine.started.includes("gate-codex"), Boolean)
    engine.finish("gate-codex")
    registerHeadroomSource(null)
    await waitFor(() => statusOf(task.id), (s) => s === "done")
  })
})

describe("scheduling helpers", () => {
  it("withinTimeout gives the fallback when a reading hangs or rejects", async () => {
    expect(await withinTimeout(new Promise<string>(() => {}), 20, "fallback")).toBe("fallback")
    expect(await withinTimeout(Promise.reject(new Error("x")), 20, "fallback")).toBe("fallback")
    expect(await withinTimeout(Promise.resolve("ok"), 20, "fallback")).toBe("ok")
  })
})
