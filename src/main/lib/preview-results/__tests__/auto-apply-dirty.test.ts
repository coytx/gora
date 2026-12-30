import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { memoryVersionStore, type VersionTarget } from "../../preview-version/git"

const notify = vi.fn()
const errors = new Map<string, Record<string, unknown>>()
const applied = new Map<string, Record<string, unknown>>()
const told = new Set<string>()
let target: VersionTarget | null = null
let tasks: Array<Record<string, unknown>> = []
let lastRun: Record<string, unknown> | undefined
let madeUp = 0
let working = false
const store = memoryVersionStore()

vi.mock("../../db", () => ({
  getSqlite: () => ({
    prepare: (sql: string) => ({
      get: () => (sql.includes("from runs") ? lastRun : sql.includes("project_tasks") ? { id: "t1", orchestratorChatId: "orch1" } : { name: "Новая страница" }),
      all: () => (sql.includes("status = 'done'") ? tasks : []),
    }),
  }),
}))
vi.mock("../../../runtime", () => ({ getRuntime: () => ({ events: { publish: vi.fn(), subscribe: vi.fn() } }) }))
vi.mock("../../project-orchestrator/runner", () => ({ projectTaskRunner: { notifyOrchestrator: (...args: unknown[]) => notify(...args) }, projectOrchestratorEvents: { on: vi.fn() } }))
vi.mock("../../project-workspace/settings", () => ({ isApplyHeld: () => false }))
vi.mock("../index", () => ({
  agentIsWorking: () => working, includedChats: async () => [], invalidateResultCaches: vi.fn(), latestCardFor: () => null, markFinal: vi.fn(), markUndone: vi.fn(), saveCapture: async () => ({ ok: true }), rescanCard: vi.fn(), pendingMadeUpForChat: () => madeUp,
}))
vi.mock("../apply-state", () => ({
  firstTelling: (key: string) => !told.has(key) && Boolean(told.add(key)),
  appliedFor: (id: string) => applied.get(id) ?? null,
  autoShotsOn: () => false,
  errorRecordFor: (id: string) => errors.get(id) ?? null,
  readAutoApply: () => ({ off: [], since: 0 }),
  saveApplied: (record: { chatId: string }) => void applied.set(record.chatId, record),
  setApplyError: (id: string, error: Record<string, unknown> | null) => void (error ? errors.set(id, error) : errors.delete(id)),
}))
vi.mock("../../preview-version", async () => {
  const real = await import("../../preview-version/git")
  return { ...real, chatVersionTarget: () => target, kvVersionStore: () => store }
})

import { applyChat, autoApplyPass } from "../auto-apply"

let root = ""
let main = ""
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", ...args], { cwd, encoding: "utf8" }).trim()
const write = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text)

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gora-autoapply-"))
  main = join(root, "main")
  execFileSync("git", ["init", "-b", "trunk", main])
  write(main, "index.html", "home\n")
  write(main, "owner.txt", "owner\n")
  git(main, "add", ".")
  git(main, "commit", "-m", "base")
})
afterAll(() => rmSync(root, { recursive: true, force: true }))
beforeEach(() => {
  notify.mockClear()
  errors.clear()
  applied.clear()
  told.clear()
  tasks = []
  lastRun = undefined
  madeUp = 0
  working = false
})

function chatCopy(name: string): VersionTarget {
  const path = join(root, `wt-${name}`)
  git(main, "worktree", "add", "-b", name, path)
  return { chatId: name, projectId: "p1", projectPath: main, worktreePath: path } as VersionTarget
}

describe("auto-apply with unsaved edits in the main folder", () => {
  it("adds the work beside the edits, keeps them, records the merge for «Отменить» and tells the main chat", async () => {
    target = chatCopy("beside")
    write(target.worktreePath!, "page.html", "page\n")
    git(target.worktreePath!, "add", ".")
    git(target.worktreePath!, "commit", "-m", "page")
    write(main, "owner.txt", "owner is typing\n")
    const result = await applyChat("beside", { auto: true, recentEditMs: 0 })
    expect(result).toMatchObject({ ok: true, withUnsavedEdits: true })
    expect(readFileSync(join(main, "page.html"), "utf8")).toBe("page\n")
    expect(readFileSync(join(main, "owner.txt"), "utf8")).toBe("owner is typing\n")
    expect(applied.get("beside")).toMatchObject({ auto: true, commit: git(main, "rev-parse", "HEAD") })
    expect(errors.has("beside")).toBe(false)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]![0]).toBe("orch1")
    expect(notify.mock.calls[0]![1]).toContain("выполнен")
    expect(notify.mock.calls[0]![1]).toContain("в основной папке были")
    expect(notify.mock.calls[0]![2]).toMatchObject({ decision: false })
    git(main, "checkout", "--", "owner.txt")
  })

  it("waits when the work changes a file being edited, tells the main chat once, then goes in once the edit is saved", async () => {
    target = chatCopy("overlap")
    write(target.worktreePath!, "owner.txt", "agent version\n")
    git(target.worktreePath!, "add", ".")
    git(target.worktreePath!, "commit", "-m", "agent")
    write(main, "owner.txt", "owner unsaved\n")
    const first = await applyChat("overlap", { auto: true, recentEditMs: 0 })
    expect(first).toMatchObject({ ok: false, code: "main-dirty", conflicts: ["owner.txt"] })
    expect(errors.get("overlap")).toMatchObject({ code: "main-dirty", conflicts: ["owner.txt"] })
    expect(readFileSync(join(main, "owner.txt"), "utf8")).toBe("owner unsaved\n")
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0]![1]).toContain("ждёт")
    // The next sweep: still waiting, the main chat is not told again
    await applyChat("overlap", { auto: true, recentEditMs: 0 })
    expect(notify).toHaveBeenCalledTimes(1)
    // The owner commits their edit: the main folder is clean, the plain merge then conflicts or goes in; either way it is no longer main-dirty
    git(main, "checkout", "--", "owner.txt")
    const third = await applyChat("overlap", { auto: true, recentEditMs: 0 })
    expect(third).toMatchObject({ ok: true })
    expect(third).not.toHaveProperty("withUnsavedEdits")
  })

  it("wakes the main agent once when the same unsaved edits keep blocking the work for 30 minutes", async () => {
    target = chatCopy("stuck")
    write(target.worktreePath!, "owner.txt", "agent stuck version\n")
    git(target.worktreePath!, "add", ".")
    git(target.worktreePath!, "commit", "-m", "agent")
    write(main, "owner.txt", "owner unsaved again\n")
    const t0 = Date.now()
    await applyChat("stuck", { auto: true, recentEditMs: 0, now: () => t0 })
    expect(errors.get("stuck")).toMatchObject({ firstAt: t0 })
    notify.mockClear()
    await applyChat("stuck", { auto: true, recentEditMs: 0, now: () => t0 + 10 * 60_000 })
    expect(notify).not.toHaveBeenCalled()
    await applyChat("stuck", { auto: true, recentEditMs: 0, now: () => t0 + 31 * 60_000 })
    const woken = notify.mock.calls.filter((call) => (call[2] as { decision?: boolean }).decision === true)
    expect(woken).toHaveLength(1)
    expect(woken[0]![0]).toBe("orch1")
    expect(woken[0]![1]).toContain("owner.txt")
    expect(woken[0]![1]).toContain("ask_owner")
    expect(errors.get("stuck")).toMatchObject({ firstAt: t0, mainWoken: true })
    await applyChat("stuck", { auto: true, recentEditMs: 0, now: () => t0 + 40 * 60_000 })
    expect(notify.mock.calls.filter((call) => (call[2] as { decision?: boolean }).decision === true)).toHaveLength(1)
    git(main, "checkout", "--", "owner.txt")
  })

  it("does not commit the files of a turn that started after the pass had looked", async () => {
    target = chatCopy("busy")
    write(target.worktreePath!, "half.html", "half\n")
    working = true
    expect(await applyChat("busy", { auto: true, recentEditMs: 0 })).toMatchObject({ ok: false, code: "nothing" })
    expect(git(target.worktreePath!, "status", "--porcelain")).toBe("?? half.html")
  })

  it("a hand-pressed «Принять» (not auto) still waits for unsaved edits", async () => {
    target = chatCopy("manual")
    write(target.worktreePath!, "manual.html", "m\n")
    git(target.worktreePath!, "add", ".")
    git(target.worktreePath!, "commit", "-m", "m")
    write(main, "owner.txt", "typing\n")
    expect(await applyChat("manual", { auto: false })).toEqual({ ok: false, code: "main-dirty" })
    git(main, "checkout", "--", "owner.txt")
  })
})

describe("what auto-apply takes", () => {
  const work = (name: string) => {
    target = chatCopy(name)
    write(target.worktreePath!, `${name}.html`, "x\n")
    git(target.worktreePath!, "add", ".")
    git(target.worktreePath!, "commit", "-m", name)
  }
  const task = (name: string, finishedAt: number, report: string) => [{ id: "t1", chatId: name, projectId: "p1", finishedAt: Math.floor(finishedAt / 1000), report }]

  it("holds made-up facts and partial reports, saying why once", async () => {
    work("held")
    tasks = task("held", Date.now(), "partial")
    await autoApplyPass()
    await autoApplyPass()
    expect(errors.get("held")).toMatchObject({ code: "unfinished" })
    expect(notify).toHaveBeenCalledTimes(1)
    // The record was cleaned by somebody else (the archive sweep did, every half hour): the same line is not said again
    errors.clear()
    await autoApplyPass()
    expect(notify).toHaveBeenCalledTimes(1)
    tasks = task("held", Date.now(), "completed")
    madeUp = 1
    await autoApplyPass()
    expect(errors.get("held")).toMatchObject({ code: "made-up" })
    expect(applied.has("held")).toBe(false)
    // Confirmed eight days later: the card promised it goes in by itself
    madeUp = 0
    await autoApplyPass(Date.now() + 8 * 24 * 3_600_000)
    expect(applied.has("held")).toBe(true)
  })

  it("takes a follow-up typed in a finished task's chat", async () => {
    work("follow")
    const finished = Date.now() - 3_600_000
    tasks = task("follow", finished, "completed")
    applied.set("follow", { chatId: "follow", at: finished + 1_000 })
    await autoApplyPass()
    expect(applied.get("follow")).not.toHaveProperty("commit")
    lastRun = { status: "completed", finishedAt: finished + 60_000 }
    await autoApplyPass()
    expect(applied.get("follow")).toHaveProperty("commit")
  })

  it("tries a failed merge again a bounded number of times", async () => {
    work("flaky")
    tasks = task("flaky", Date.now(), "completed")
    git(main, "checkout", "--detach")
    let now = Date.now()
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      for (let pass = 0; pass < 8; pass++) {
        vi.setSystemTime(now)
        await autoApplyPass(now)
        now += 2 * 3_600_000
      }
    } finally {
      vi.useRealTimers()
      git(main, "checkout", "trunk")
    }
    expect(errors.get("flaky")).toMatchObject({ code: "failed", tries: 5, gaveUp: true })
    expect(notify).toHaveBeenCalledTimes(2)
  })
})
