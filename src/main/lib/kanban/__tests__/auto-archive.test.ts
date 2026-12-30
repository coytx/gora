/**
 * The board's auto-archive, server side: what qualifies, what is protected, the pass that archives (through the same
 * code as `chats.archive`, so `chats.restore` undoes it), the setting and the pins the desktop reports. A fixture DB;
 * the git and result reads are injected except for the uncommitted-files check, which runs on a real repository.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

const DAY = 86_400_000
const NOW = Date.UTC(2026, 10, 26, 12, 0, 0)
const sec = (ms: number) => Math.floor(ms / 1000)

describe("board auto-archive", () => {
  let profileRoot: string
  let db: typeof import("../../db")
  let mod: typeof import("../auto-archive")
  let kanban: any
  let chatsCaller: any
  let repo: string
  let git: (...args: string[]) => void

  const sqlite = () => db.getSqlite()
  /** A chat the owner started himself: no task behind it. */
  const addOwnChat = (id: string, ageDays: number, extra: Record<string, unknown> = {}) => {
    const at = new Date(NOW - ageDays * DAY)
    db.getDatabase().insert(db.chats).values({ id, name: id, projectId: "p", createdAt: at, updatedAt: at, ...extra } as never).run()
  }
  /** A helper's chat: its task is done unless the test says otherwise with `addTask`. */
  const addChat = (id: string, ageDays: number, extra: Record<string, unknown> = {}) => {
    addOwnChat(id, ageDays, extra)
    if (!extra.kind) addTask(id, "main-chat", "done")
  }
  const addRun = (chatId: string, status: string, ageDays = 0) => {
    const at = NOW - ageDays * DAY
    sqlite()
      .prepare(
        `INSERT INTO runs (id, client_message_id, request_hash, sub_chat_id, chat_id, target, provider, status, owner_epoch, input_json, accepted_at, created_at, updated_at)
         VALUES (?, ?, 'h', ?, ?, 'chat', 'claude', ?, 0, '{}', ?, ?, ?)`,
      )
      .run(`run-${chatId}-${status}`, `m-${chatId}-${status}`, `sub-${chatId}`, chatId, status, at, at, at)
  }
  const addSubChat = (chatId: string, ageDays: number) => {
    const at = new Date(NOW - ageDays * DAY)
    db.getDatabase().insert(db.subChats).values({ id: `sub-${chatId}`, chatId, createdAt: at, updatedAt: at } as never).run()
  }
  const addTask = (taskChatId: string, orchestratorChatId: string, status: string) => {
    const at = sec(NOW)
    sqlite()
      .prepare(
        `INSERT OR REPLACE INTO project_tasks (id, project_id, orchestrator_chat_id, task_chat_id, title, provider, status, idempotency_key, created_at, updated_at)
         VALUES (?, 'p', ?, ?, 't', 'claude', ?, ?, ?, ?)`,
      )
      .run(`task-${taskChatId}`, orchestratorChatId, taskChatId, status, `k-${taskChatId}`, at, at)
  }
  const quiet = (overrides: Partial<import("../auto-archive").ArchiveSignals> = {}): import("../auto-archive").ArchiveSignals => ({
    busyChatIds: () => new Set(),
    waitingResultChatIds: () => new Set(),
    pendingPlanChatIds: async () => new Set(),
    isDirty: async () => false,
    hasOpenVersion: async () => false,
    ...overrides,
  })
  /** Auto-archive as if it started long ago (quiet time counts from `since`), with these projects left alone. */
  const startedLongAgo = (off: string[] = []) =>
    sqlite().prepare("INSERT OR REPLACE INTO hub_runtime (key, value) VALUES ('kanban.autoArchive', ?)").run(JSON.stringify({ days: 7, since: NOW - 365 * DAY, off }))
  const archivedAt = (id: string) => db.getDatabase().select().from(db.chats).all().find((chat: any) => chat.id === id)?.archivedAt ?? null

  beforeAll(async () => {
    profileRoot = mkdtempSync(join(tmpdir(), "gora-auto-archive-"))
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot }))
    db = await import("../../db")
    db.initDatabase()
    mod = await import("../auto-archive")
    const now = new Date(NOW)
    db.getDatabase().insert(db.projects).values({ id: "p", name: "P", path: "/tmp/p", createdAt: now, updatedAt: now }).run()
    const { createHeadlessContext } = await import("../../trpc/index")
    kanban = (await import("../../trpc/routers/kanban")).kanbanRouter.createCaller(createHeadlessContext("test"))
    chatsCaller = (await import("../../trpc/routers/chats")).chatsRouter.createCaller(createHeadlessContext("test"))
    repo = join(profileRoot, "repo")
    mkdirSync(repo)
    git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" })
    git("init", "-q")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init")
  })

  afterAll(() => {
    db.closeDatabase()
    rmSync(profileRoot, { recursive: true, force: true })
  })

  beforeEach(() => {
    sqlite().exec("DELETE FROM project_tasks; DELETE FROM runs; DELETE FROM sub_chats; DELETE FROM chats; DELETE FROM hub_runtime")
    addOwnChat("main-chat", 0, { kind: "agent" })
  })

  const select = (signals = quiet(), pinned: string[] = [], days = 7, checkGit = true) =>
    mod.selectAutoArchive({ days, now: NOW, pinned: new Set(pinned), signals, checkGit })
  const dueIds = async (...args: Parameters<typeof select>) => (await select(...args)).due.map((c) => c.id).sort()

  it("takes a finished workspace chat quiet for longer than the setting, and announces the one that is not yet", async () => {
    addChat("old", 10)
    addChat("fresh", 2)
    const selection = await select()
    expect(selection.due.map((c) => c.id)).toEqual(["old"])
    expect(selection.upcoming.map((c) => c.id)).toEqual(["fresh"])
    expect(selection.upcoming[0]!.eligibleAt).toBe(NOW - 2 * DAY + 7 * DAY)
    expect(await dueIds(quiet(), [], 1)).toEqual(["fresh", "old"])
    expect(await dueIds(quiet(), [], 30)).toEqual([])
  })

  it("never takes a chat the owner started himself, however long it is quiet, nor announces it", async () => {
    addOwnChat("own-old", 400)
    addOwnChat("own-fresh", 2)
    addChat("helper", 400)
    const selection = await select()
    expect(selection.due.map((c) => c.id)).toEqual(["helper"])
    expect(selection.upcoming).toEqual([])
  })

  it("counts the newest activity of the chat, its sub-chats and its runs", async () => {
    addChat("sub-active", 20)
    addSubChat("sub-active", 1)
    addChat("run-recent", 20)
    addSubChat("run-recent", 20)
    addRun("run-recent", "completed", 2)
    addChat("really-old", 20)
    addSubChat("really-old", 20)
    addRun("really-old", "completed", 20)
    expect(await dueIds()).toEqual(["really-old"])
  })

  it("never takes a project's main chat, an orchestrator, hub and document chats", async () => {
    addChat("main", 30, { kind: "project" })
    addChat("hub", 30, { kind: "hub" })
    addChat("doc", 30, { kind: "document" })
    addChat("orch", 30)
    addChat("child", 30)
    addTask("child", "orch", "done")
    expect(await dueIds()).toEqual(["child"])
  })

  it("keeps a pinned chat, one with a running run, an open task, a waiting plan, a waiting result", async () => {
    for (const id of ["pinned", "running", "queued-task", "needs-answer", "free"]) addChat(id, 30)
    addOwnChat("plan", 30)
    addChat("result", 3)
    addSubChat("running", 30)
    addRun("running", "running")
    addChat("orch", 30)
    addTask("queued-task", "orch", "queued")
    addTask("needs-answer", "orch", "needs_input")
    const signals = quiet({
      busyChatIds: () => new Set(["busy-in-memory"]),
      pendingPlanChatIds: async () => new Set(["plan"]),
      waitingResultChatIds: () => new Set(["result"]),
    })
    addChat("busy-in-memory", 30)
    expect(await dueIds(signals, ["pinned"], 1)).toEqual(["free"])
  })

  it("keeps a chat with uncommitted files or an unaccepted version, but only reads git for the chats that are due", async () => {
    addChat("dirty", 3, { worktreePath: "/w/dirty", branch: "b1" })
    addChat("open-version", 3, { worktreePath: "/w/open", branch: "b2" })
    addChat("clean", 3, { worktreePath: "/w/clean", branch: "b3" })
    addChat("young-dirty", 0.5, { worktreePath: "/w/young", branch: "b4" })
    const asked: string[] = []
    const signals = quiet({
      isDirty: async (c) => (asked.push(c.id), c.id === "dirty" || c.id === "young-dirty"),
      hasOpenVersion: async (id) => id === "open-version",
    })
    expect(await dueIds(signals, [], 1)).toEqual(["clean"])
    expect(asked.sort()).toEqual(["clean", "dirty", "open-version"])
    asked.length = 0
    expect((await select(signals, [], 1, false)).due.map((c) => c.id).sort()).toEqual(["clean", "dirty", "open-version"])
    expect(asked).toEqual([])
  })

  it("reads uncommitted files in a real worktree like the manual archive, and a missing folder is clean", async () => {
    const real = mod.defaultSignals()
    const candidate = { id: "x", projectId: "p", worktreePath: repo, branch: "b", lastActivityAt: 0, eligibleAt: 0 }
    expect(await real.isDirty(candidate)).toBe(false)
    writeFileSync(join(repo, "tracked.txt"), "v1")
    git("add", "tracked.txt")
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "tracked")
    expect(await real.isDirty(candidate)).toBe(false)
    writeFileSync(join(repo, "tracked.txt"), "v2")
    expect(await real.isDirty(candidate)).toBe(true)
    expect(await real.isDirty({ ...candidate, branch: null })).toBe(false)
    expect(await real.isDirty({ ...candidate, worktreePath: join(repo, "gone") })).toBe(false)
    git("checkout", "tracked.txt")
  })

  it("does not count untracked artefacts (screenshots, lockfiles, generated files) as uncommitted work", async () => {
    const real = mod.defaultSignals()
    const candidate = { id: "x", projectId: "p", worktreePath: repo, branch: "b", lastActivityAt: 0, eligibleAt: 0 }
    mkdirSync(join(repo, ".ws04-shots"))
    writeFileSync(join(repo, ".ws04-shots", "a.png"), "x")
    writeFileSync(join(repo, "pnpm-lock.yaml"), "x")
    expect(await real.isDirty(candidate)).toBe(false)
    rmSync(join(repo, ".ws04-shots"), { recursive: true })
    rmSync(join(repo, "pnpm-lock.yaml"))
  })

  it("keeps a chat whose git cannot be read (it is not a repository any more) instead of guessing", async () => {
    const real = mod.defaultSignals()
    const broken = join(profileRoot, "not-a-repo")
    mkdirSync(broken)
    expect(await real.isDirty({ id: "x", projectId: "p", worktreePath: broken, branch: "b", lastActivityAt: 0, eligibleAt: 0 })).toBe(true)
  })

  it("does not hold a chat for ever: quiet 7 days, a waiting result card, an unaccepted version and uncommitted files stop holding it", async () => {
    // Shaped like the real skipped chats: 3-5 days old (still held) and 24, 44 days old, result card never decided, worktree dirty
    addChat("acme-13d", 5, { worktreePath: "/w/c", branch: "c" })
    addChat("legal-24d", 24, { worktreePath: "/w/l", branch: "l" })
    addChat("mobile-44d", 44, { worktreePath: "/w/m", branch: "m" })
    addChat("rt-8d", 3, { worktreePath: "/w/r", branch: "r" })
    addChat("dirty-8d", 3, { worktreePath: "/w/d", branch: "d" })
    const signals = quiet({
      waitingResultChatIds: () => new Set(["acme-13d", "legal-24d", "rt-8d"]),
      isDirty: async () => true,
      hasOpenVersion: async () => true,
    })
    const selection = await select(signals, [], 1)
    expect(selection.due.map((c) => c.id).sort()).toEqual(["legal-24d", "mobile-44d"])
    expect(selection.held.waitingResult).toBe(2)
    expect(selection.held.dirty).toBe(1)
    // a 30 day setting stretches the stale limit
    expect(await dueIds(signals, [], 30)).toEqual(["mobile-44d"])
  })

  it("with auto-apply on, a waiting result card stops holding a chat once it is quiet for the setting; changes with no card keep the long hold", async () => {
    addChat("partial-5d", 5, { worktreePath: "/w/a", branch: "a" })
    addChat("dirty-5d", 5, { worktreePath: "/w/b", branch: "b" })
    addChat("young", 0.5, { worktreePath: "/w/y", branch: "y" })
    addChat("by-hand-5d", 5, { worktreePath: "/w/h", branch: "h" })
    const signals = quiet({
      waitingResultChatIds: () => new Set(["partial-5d", "by-hand-5d", "young"]),
      isDirty: async (c) => c.id === "dirty-5d",
      hasOpenVersion: async () => true,
      autoApplyOn: (projectId) => projectId === "p",
    })
    const selection = await select(signals, [], 1)
    expect(selection.due.map((c) => c.id).sort()).toEqual(["partial-5d", "by-hand-5d"].sort())
    // tracked changes or an unmerged version with no waiting card are not let go at the setting (auto-apply may still retry them)
    expect(selection.held.dirty).toBe(1)
    expect(selection.staleWaiting.sort()).toEqual(["by-hand-5d", "partial-5d"])
    // a project kept by hand (auto-apply off): the old 7 day hold
    const byHand = await select({ ...signals, autoApplyOn: () => false }, [], 1)
    expect(byHand.due.map((c) => c.id)).toEqual([])
    expect(byHand.held.waitingResult).toBe(2)
  })

  it("reads the projects kept by hand live from auto-apply, not only the copy taken at the first start", async () => {
    addChat("a", 5)
    expect((await select(quiet({ autoApplyOff: () => ["p"] }), [], 1)).due).toEqual([])
    expect((await select(quiet({ autoApplyOff: () => [] }), [], 1)).due.map((c) => c.id)).toEqual(["a"])
  })

  it("a plan waiting in the chat of a finished task does not hold it; an ordinary chat with a plan stays", async () => {
    addChat("orch", 30)
    addChat("done-plan", 30)
    addChat("failed-plan", 30)
    addChat("running-plan", 30)
    addOwnChat("chat-plan", 30)
    addTask("done-plan", "orch", "done")
    addTask("failed-plan", "orch", "failed")
    addTask("running-plan", "orch", "running")
    const signals = quiet({ pendingPlanChatIds: async () => new Set(["done-plan", "failed-plan", "running-plan", "chat-plan"]) })
    expect((await dueIds(signals, [], 1)).sort()).toEqual(["done-plan"])
  })

  it("never takes the chat of a failed or cancelled task, unless a later turn completed or it was dismissed", async () => {
    addChat("orch", 30)
    for (const id of ["failed", "cancelled", "retried", "dismissed"]) addChat(id, 30)
    addTask("failed", "orch", "failed")
    addTask("cancelled", "orch", "cancelled")
    addTask("retried", "orch", "failed")
    addTask("dismissed", "orch", "cancelled")
    addSubChat("retried", 30)
    addRun("retried", "completed", -1)
    sqlite().prepare("INSERT INTO hub_runtime (key, value) VALUES (?, '1')").run(`project-task:dismissed:task-dismissed`)
    const { dismissedTaskIds } = await import("../../project-orchestrator/attention-marks")
    expect([...dismissedTaskIds(["task-dismissed"])]).toEqual(["task-dismissed"])
    // Past the later turn too, so only the rule under test holds anything
    const later = await mod.selectAutoArchive({ days: 1, now: NOW + 3 * DAY, pinned: new Set(), signals: quiet(), checkGit: true })
    expect(later.due.map((c) => c.id).sort()).toEqual(["dismissed", "retried"])
  })

  it("a pass clears the apply errors of chats that are archived or gone, and tells the main chat what went with work not added", async () => {
    startedLongAgo()
    sqlite().prepare("INSERT OR REPLACE INTO hub_runtime (key, value) VALUES ('kanban.pinnedChats', ?)").run(JSON.stringify({ ids: [] }))
    addChat("orch", 30)
    addChat("kept", 0)
    addChat("quiet-task", 30)
    addTask("quiet-task", "orch", "done")
    const err = { code: "main-dirty", conflicts: ["a.md"], at: NOW, fingerprint: "f", agentAsked: false }
    sqlite().prepare("INSERT OR REPLACE INTO hub_runtime (key, value) VALUES ('results.applyErrors', ?)").run(JSON.stringify({ "quiet-task": err, kept: err, ghost: err }))
    const archived: string[] = []
    await mod.autoArchivePass({
      now: NOW,
      signals: quiet({ waitingResultChatIds: () => new Set(["quiet-task"]), autoApplyOn: () => true }),
      archive: (id) => {
        archived.push(id)
        sqlite().prepare("UPDATE chats SET archived_at = ? WHERE id = ?").run(NOW, id)
      },
    })
    expect(archived).toEqual(["quiet-task"])
    const left = JSON.parse((sqlite().prepare("SELECT value FROM hub_runtime WHERE key = 'results.applyErrors'").get() as { value: string }).value)
    expect(Object.keys(left)).toEqual(["kept"])
  })

  it("still keeps a stale chat that is running, planning, pinned or in an open task", async () => {
    for (const id of ["running", "pinned", "needs"]) addChat(id, 60)
    addOwnChat("plan", 60)
    addChat("orch", 60)
    addSubChat("running", 60)
    addRun("running", "running")
    addTask("needs", "orch", "needs_input")
    const signals = quiet({ pendingPlanChatIds: async () => new Set(["plan"]), waitingResultChatIds: () => new Set(["running", "plan", "pinned", "needs"]) })
    expect(await dueIds(signals, ["pinned"])).toEqual([])
  })

  it("the board does not list a chat that was sent to the trash", async () => {
    addChat("live", 3)
    addChat("trashed", 3, { deletedAt: new Date(NOW) })
    expect((await chatsCaller.list({})).map((chat: any) => chat.id)).toEqual(["live"])
  })

  it("does not count Gora's own .gora/ folder as uncommitted work, anything else still does", async () => {
    const real = mod.defaultSignals()
    const candidate = { id: "x", projectId: "p", worktreePath: repo, branch: "b", lastActivityAt: 0, eligibleAt: 0 }
    mkdirSync(join(repo, ".gora"))
    writeFileSync(join(repo, ".gora", "state.json"), "{}")
    expect(await real.isDirty(candidate)).toBe(false)
    writeFileSync(join(repo, "tracked.txt"), "changed")
    expect(await real.isDirty(candidate)).toBe(true)
    git("checkout", "tracked.txt")
    rmSync(join(repo, ".gora"), { recursive: true })
    expect(mod.hasUserFiles([{ path: ".gora/a" }, { path: ".gora" }])).toBe(false)
    expect(mod.hasUserFiles([{ path: ".gora/a" }, { path: "src/.gora/a" }])).toBe(true)
    expect(mod.hasUserFiles([{ path: ".gorarc" }])).toBe(true)
  })

  it("an untracked new source file is uncommitted work, untracked build output and screenshots are not", async () => {
    const real = mod.defaultSignals()
    const candidate = { id: "x", projectId: "p", worktreePath: repo, branch: "b", lastActivityAt: 0, eligibleAt: 0 }
    mkdirSync(join(repo, "dist"))
    writeFileSync(join(repo, "dist", "a.js"), "x")
    writeFileSync(join(repo, "shot.png"), "x")
    writeFileSync(join(repo, "pnpm-lock.yaml"), "x")
    expect(await real.isDirty(candidate)).toBe(false)
    writeFileSync(join(repo, "new-panel.tsx"), "x")
    expect(await real.isDirty(candidate)).toBe(true)
    expect(mod.isArtefactPath("src/new-panel.tsx")).toBe(false)
    expect(mod.isArtefactPath("dist/")).toBe(true)
    rmSync(join(repo, "dist"), { recursive: true })
    for (const f of ["shot.png", "pnpm-lock.yaml", "new-panel.tsx"]) rmSync(join(repo, f))
  })

  describe("the setting and the pins", () => {
    it("defaults to 7 days, can be switched off or set to an offered number", async () => {
      expect(mod.readAutoArchiveDays()).toBe(7)
      expect((await kanban.autoArchive()).days).toBe(7)
      expect(await kanban.setAutoArchive({ days: 14 })).toEqual({ days: 14 })
      expect(mod.readAutoArchiveDays()).toBe(14)
      expect(await kanban.setAutoArchive({ days: null })).toEqual({ days: null })
      expect(mod.readAutoArchiveDays()).toBeNull()
      expect((await kanban.autoArchive()).days).toBeNull()
      await expect(kanban.setAutoArchive({ days: 5 })).rejects.toThrow()
      await expect(kanban.setAutoArchive({ days: 0 })).rejects.toThrow()
      expect(mod.readAutoArchiveDays()).toBeNull()
    })

    it("replaces the pins of the chats the desktop saw and keeps the others", async () => {
      expect(mod.readPinnedChats().synced).toBe(false)
      await kanban.syncPins({ pinned: ["a", "b"], scope: ["a", "b", "c"] })
      expect([...mod.readPinnedChats().ids].sort()).toEqual(["a", "b"])
      await kanban.syncPins({ pinned: ["c"], scope: ["b", "c"] })
      expect([...mod.readPinnedChats().ids].sort()).toEqual(["a", "c"])
      expect(mod.readPinnedChats().synced).toBe(true)
    })
  })

  describe("the pass", () => {
    it("does nothing while no desktop has reported pins, or when it is off", async () => {
      addChat("old", 30)
      const archived: string[] = []
      expect(await mod.autoArchivePass({ now: NOW, signals: quiet(), archive: (id) => void archived.push(id) })).toEqual([])
      await kanban.syncPins({ pinned: [], scope: [] })
      await kanban.setAutoArchive({ days: null })
      expect(await mod.autoArchivePass({ now: NOW, signals: quiet(), archive: (id) => void archived.push(id) })).toEqual([])
      expect(archived).toEqual([])
    })

    it("archives with the code of chats.archive, keeps the worktree, records the run, and chats.restore undoes it", async () => {
      addChat("old", 30)
      addChat("pinned", 30)
      addChat("fresh", 1)
      addChat("with-copy", 30, { worktreePath: repo, branch: "feat/x" })
      await kanban.syncPins({ pinned: ["pinned"], scope: ["old", "pinned", "fresh", "with-copy"] })
      startedLongAgo()
      const archived = await mod.autoArchivePass({ now: NOW, signals: quiet() })
      expect(archived.sort()).toEqual(["old", "with-copy"])
      expect(archivedAt("old")).not.toBeNull()
      expect(archivedAt("pinned")).toBeNull()
      expect(archivedAt("fresh")).toBeNull()
      const copy = db.getDatabase().select().from(db.chats).all().find((chat: any) => chat.id === "with-copy")!
      expect(copy.worktreePath).toBe(repo)
      expect(mod.readLastAutoArchive()).toMatchObject({ at: NOW, count: 2 })
      const status = await mod.autoArchiveStatus({ now: NOW, signals: quiet() })
      expect(status.active).toBe(true)
      expect(status.upcoming).toEqual({ count: 1, at: NOW - 1 * DAY + 7 * DAY })
      expect(status.last?.count).toBe(2)
      await chatsCaller.restore({ id: "old" })
      expect(archivedAt("old")).toBeNull()
      expect((await chatsCaller.listArchived({})).map((chat: any) => chat.id)).toEqual(["with-copy"])
    })

    it("keeps a running total and sums the last day, so a quiet pass does not hide a busy one", async () => {
      for (const id of ["a", "b", "c"]) addChat(id, 30)
      await kanban.syncPins({ pinned: [], scope: [] })
      startedLongAgo()
      const mark = (id: string) => void sqlite().prepare("UPDATE chats SET archived_at = ? WHERE id = ?").run(sec(NOW), id)
      expect(await mod.autoArchivePass({ now: NOW, signals: quiet(), archive: mark })).toHaveLength(3)
      addChat("d", 30)
      const later = NOW + 2 * 3_600_000
      expect(await mod.autoArchivePass({ now: later, signals: quiet(), archive: mark })).toEqual(["d"])
      const status = await mod.autoArchiveStatus({ now: later, signals: quiet() })
      expect(status.last?.count).toBe(4)
      expect([...(status.last?.chatIds ?? [])].sort()).toEqual(["a", "b", "c", "d"])
      expect(status.total).toBe(4)
      const nextWeek = NOW + 3 * DAY
      expect((await mod.autoArchiveStatus({ now: nextWeek, signals: quiet() })).total).toBe(4)
    })

    it("does not sweep old chats on the first day: quiet time counts from when it started, they are announced", async () => {
      addChat("old", 30)
      addChat("older", 90)
      await kanban.syncPins({ pinned: [], scope: [] })
      expect(await mod.autoArchivePass({ now: NOW, signals: quiet(), archive: () => {} })).toEqual([])
      expect(mod.readAutoArchiveConfig().since).toBe(NOW)
      const status = await mod.autoArchiveStatus({ now: NOW, signals: quiet() })
      expect(status.upcoming).toEqual({ count: 2, at: NOW + 7 * DAY })
      const archived: string[] = []
      expect((await mod.autoArchivePass({ now: NOW + 7 * DAY, signals: quiet(), archive: (id) => void archived.push(id) })).sort()).toEqual(["old", "older"])
    })

    it("leaves alone the projects kept by hand, taken from auto-apply when it first starts", async () => {
      sqlite().prepare("INSERT OR REPLACE INTO hub_runtime (key, value) VALUES ('results.autoApply', ?)").run(JSON.stringify({ off: ["p"], since: 0 }))
      expect(mod.readAutoArchiveConfig(undefined, NOW).off).toEqual(["p"])
      sqlite().prepare("DELETE FROM hub_runtime WHERE key = 'kanban.autoArchive'").run()
      startedLongAgo(["p"])
      addChat("old", 30)
      await kanban.syncPins({ pinned: [], scope: [] })
      expect(await mod.autoArchivePass({ now: NOW, signals: quiet(), archive: () => {} })).toEqual([])
      startedLongAgo([])
      expect(await mod.autoArchivePass({ now: NOW, signals: quiet(), archive: () => {} })).toEqual(["old"])
    })
  })
})
