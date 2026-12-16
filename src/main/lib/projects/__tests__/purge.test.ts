/**
 * «Удалить навсегда» (purge.ts): the project and everything of it goes, the other projects stay, a busy or protected
 * project is refused, and a restarted job finishes without touching what is already gone.
 * Everything lives in a temporary tree with its own profile. SQLite: Electron's Node.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

describe.skipIf(!process.versions.electron)("purging projects for good", () => {
  let base: string
  let roots: { workspaces: string; worktrees: string; artifacts: string; assets: string }
  let db: typeof import("../../db")
  let mod: typeof import("../purge")
  let deps: import("../purge").PurgeDeps
  let dockerCalls: string[][]
  let counter = 0
  const now = () => new Date()
  const ws = (...parts: string[]) => join(roots.workspaces, ...parts)
  const folder = (path: string) => { mkdirSync(path, { recursive: true }); writeFileSync(join(path, "README.md"), "x"); return path }
  const sql = () => db.getSqlite()
  const has = (table: string, column: string, value: string) => Number((sql().prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(value) as { n: number }).n) > 0

  function addProject(path: string, name = `P${++counter}`): string {
    const id = `proj${String(++counter).padStart(6, "0")}`
    db.getDatabase().insert(db.projects).values({ id, name, path, createdAt: now(), updatedAt: now() }).run()
    return id
  }
  function addChat(projectId: string, extra: { worktreePath?: string; branch?: string; name?: string; kind?: string } = {}): string {
    const id = `chat${String(++counter).padStart(6, "0")}`
    db.getDatabase().insert(db.chats).values({ id, name: extra.name ?? id, projectId, kind: extra.kind ?? "workspace", worktreePath: extra.worktreePath ?? null, branch: extra.branch ?? null, createdAt: now(), updatedAt: now() }).run()
    return id
  }
  /** A project with a chat, sub-chat, a finished run with an event, a task, runtime keys, an asset, an automation, artifacts and a worktree */
  function fullProject(name: string) {
    const path = folder(ws(name))
    mkdirSync(join(path, ".git"), { recursive: true })
    const id = addProject(path, name)
    const worktree = folder(join(roots.worktrees, name, "wt-1"))
    const main = addChat(id, { kind: "project", name: "Main" })
    const chat = addChat(id, { worktreePath: worktree, branch: `gora/${name}` })
    const sub = `sub${String(++counter).padStart(6, "0")}`
    db.getDatabase().insert(db.subChats).values({ id: sub, chatId: chat, mode: "agent" }).run()
    const run = `run${String(++counter).padStart(6, "0")}`
    db.getDatabase().insert(db.runs).values({ id: run, clientMessageId: `m${run}`, requestHash: "h", subChatId: sub, chatId: chat, target: "workspace", provider: "claude-code", status: "completed", ownerEpoch: 0, inputJson: "{}", acceptedAt: 1, createdAt: 1, updatedAt: 1 }).run()
    sql().prepare("INSERT INTO run_events (run_id, seq, type, payload, created_at) VALUES (?, 1, ?, ?, 1)").run(run, "text", "{}")
    const task = `task${String(++counter).padStart(6, "0")}`
    db.getDatabase().insert(db.projectTasks).values({ id: task, projectId: id, orchestratorChatId: main, taskChatId: chat, title: "Done work", provider: "codex", status: "done", idempotencyKey: `k-${task}`, createdAt: now(), updatedAt: now() }).run()
    sql().prepare("INSERT INTO hub_runtime (key, value) VALUES (?, ?)").run(`results.apply:${id}`, "1")
    sql().prepare("INSERT INTO hub_runtime (key, value) VALUES (?, ?)").run(`chat.model:${chat}`, "x")
    mkdirSync(join(roots.assets, "upload", `a-${id}`), { recursive: true })
    writeFileSync(join(roots.assets, "upload", `a-${id}`, "f.txt"), "bytes")
    sql().prepare("INSERT INTO assets (id, kind, owner_type, owner_id, name, size, relative_path, created_at) VALUES (?, ?, ?, ?, ?, 5, ?, 1)").run(`a-${id}`, "upload", "chat", chat, "f.txt", `upload/a-${id}/f.txt`)
    db.getDatabase().insert(db.automations).values({ id: `auto${id}`, name: "Nightly", prompt: "p", targetKind: "project", projectId: id, triggerKind: "schedule", trigger: "{}" } as never).run()
    const artifacts = folder(join(roots.artifacts, id, chat))
    return { id, path, worktree, chat, task, artifacts, name }
  }

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "gora-purge-")))
    roots = { workspaces: join(base, "files", "workspaces"), worktrees: join(base, "home", ".gora", "worktrees"), artifacts: join(base, "profile", "task-artifacts"), assets: join(base, "profile", "data", "assets") }
    for (const dir of Object.values(roots)) mkdirSync(dir, { recursive: true })
    const { installRuntime } = await import("../../../runtime")
    const { createTestRuntime } = await import("../../../runtime/testing")
    installRuntime(createTestRuntime({ profileRoot: join(base, "profile") }))
    db = await import("../../db")
    db.initDatabase()
    mod = await import("../purge")
  })
  beforeEach(() => {
    dockerCalls = []
    deps = {
      roots: () => roots,
      protectedPaths: () => [ws("gora")],
      protectedProjectIds: () => ["protectedid0001"],
      listWorktrees: async () => [],
      docker: async (args) => { dockerCalls.push(args); return args[0] === "ps" ? "cont1\ncont2\n" : args[0] === "volume" && args[1] === "ls" ? "vol1\n" : "" },
      stopPreviews: async () => undefined,
      now: () => 1_700_000_000_000,
      log: () => undefined,
    }
  })
  afterAll(() => { db.closeDatabase(); rmSync(base, { recursive: true, force: true }) })

  it("removes the project, its data, files, worktrees, artifacts, containers and schedules, and nothing else", async () => {
    const a = fullProject("alpha")
    const b = fullProject("beta")
    const started = await mod.startProjectPurge([a.id], { deps, awaitDone: true })
    expect(started.projects).toEqual([{ id: a.id, name: "alpha", status: "started" }])
    expect(has("projects", "id", a.id)).toBe(false)
    expect(has("chats", "project_id", a.id)).toBe(false)
    expect(has("project_tasks", "id", a.task)).toBe(false)
    expect(has("sub_chats", "chat_id", a.chat)).toBe(false)
    expect(has("runs", "chat_id", a.chat)).toBe(false)
    expect(Number((sql().prepare("SELECT COUNT(*) AS n FROM run_events WHERE run_id IN (SELECT id FROM runs WHERE chat_id = ?)").get(a.chat) as { n: number }).n)).toBe(0)
    expect(has("hub_runtime", "key", `results.apply:${a.id}`)).toBe(false)
    expect(has("hub_runtime", "key", `chat.model:${a.chat}`)).toBe(false)
    expect(has("assets", "id", `a-${a.id}`)).toBe(false)
    expect(has("automations", "project_id", a.id)).toBe(false)
    expect(existsSync(a.path)).toBe(false)
    expect(existsSync(a.worktree)).toBe(false)
    expect(existsSync(join(roots.artifacts, a.id))).toBe(false)
    expect(existsSync(join(roots.assets, "upload", `a-${a.id}`, "f.txt"))).toBe(false)
    expect(dockerCalls.map((call) => call.slice(0, 2).join(" "))).toEqual(["ps -aq", "volume ls", "rm -f", "volume rm"])
    expect(dockerCalls[0]).toContain(`label=gora.project=${a.id}`)
    // the other project is untouched
    expect(has("projects", "id", b.id)).toBe(true)
    expect(has("chats", "project_id", b.id)).toBe(true)
    expect(has("hub_runtime", "key", `results.apply:${b.id}`)).toBe(true)
    expect(has("automations", "project_id", b.id)).toBe(true)
    expect(existsSync(join(b.path, "README.md"))).toBe(true)
    expect(existsSync(b.worktree)).toBe(true)
    expect(existsSync(b.artifacts)).toBe(true)
    const job = mod.getPurgeJob(started.jobId!)!
    expect(job.finishedAt).not.toBeNull()
    expect(job.items[0]).toMatchObject({ status: "done" })
    expect(job.items[0]!.log.join("\n")).toContain("removed")
  })

  it("cleans the id out of the pinned list", async () => {
    const p = fullProject("listed")
    sql().prepare("INSERT OR REPLACE INTO hub_runtime (key, value) VALUES (?, ?)").run("projects.pinned", JSON.stringify([p.id, "other-project"]))
    await mod.startProjectPurge([p.id], { deps, awaitDone: true })
    expect(JSON.parse((sql().prepare("SELECT value FROM hub_runtime WHERE key = ?").get("projects.pinned") as { value: string }).value)).toEqual(["other-project"])
  })

  it("refuses a project with a running task or run and keeps everything", async () => {
    const p = fullProject("busy")
    sql().prepare("UPDATE project_tasks SET status = ? WHERE id = ?").run("running", p.task)
    const result = await mod.startProjectPurge([p.id], { deps, awaitDone: true })
    expect(result.jobId).toBeNull()
    expect(result.projects[0]).toMatchObject({ status: "blocked", blocked: "busy", busy: { tasks: ["Done work"] } })
    expect(has("projects", "id", p.id)).toBe(true)
    expect(existsSync(join(p.path, "README.md"))).toBe(true)
    // a run that is going blocks too
    sql().prepare("UPDATE project_tasks SET status = ? WHERE id = ?").run("done", p.task)
    sql().prepare("UPDATE runs SET status = ? WHERE chat_id = ?").run("running", p.chat)
    const again = await mod.planProjectPurge([p.id], deps)
    expect(again[0]).toMatchObject({ blocked: "busy" })
    expect(again[0]!.busy.chats.length).toBe(1)
  })

  it("never purges the Gora repo, a protected project id, a symlinked folder or a folder holding another project", async () => {
    const repo = addProject(folder(ws("gora")), "Gora")
    const protectedId = "protectedid0001"
    db.getDatabase().insert(db.projects).values({ id: protectedId, name: "Pinned", path: folder(ws("keepme")), createdAt: now(), updatedAt: now() }).run()
    const target = folder(join(base, "elsewhere", "victim"))
    symlinkSync(target, ws("linked"))
    const linked = addProject(ws("linked"), "Linked")
    const parent = addProject(folder(ws("parent")), "Parent")
    addProject(folder(ws("parent", "child")), "Child")
    const ids = [repo, protectedId, linked, parent]
    const plan = await mod.planProjectPurge(ids, deps)
    expect(Object.fromEntries(plan.map((item) => [item.name, item.blocked]))).toEqual({ Gora: "protected", Pinned: "protected", Linked: "symlink", Parent: "holds_protected" })
    const result = await mod.startProjectPurge(ids, { deps, awaitDone: true })
    expect(result.jobId).toBeNull()
    for (const id of ids) expect(has("projects", "id", id)).toBe(true)
    expect(existsSync(join(target, "README.md"))).toBe(true)
    expect(existsSync(ws("gora", "README.md"))).toBe(true)
  })

  it("a project folder outside the workspaces goes from Gora but its folder stays on disk", async () => {
    const outside = folder(join(base, "mac-import", "site"))
    const id = addProject(outside, "Outside")
    const plan = await mod.planProjectPurge([id], deps)
    expect(plan[0]).toMatchObject({ blocked: null, folderKept: "outside" })
    await mod.startProjectPurge([id], { deps, awaitDone: true })
    expect(has("projects", "id", id)).toBe(false)
    expect(existsSync(join(outside, "README.md"))).toBe(true)
  })

  it("a restarted job finishes from its snapshot: a failed step is retried and finished steps are not repeated", async () => {
    const p = fullProject("restart")
    // docker is down for the first run: everything before it is done, the folder is not touched yet
    const broken = { ...deps, docker: async () => { throw new Error("boom") } }
    const first = await mod.startProjectPurge([p.id], { deps: broken, awaitDone: true })
    const failed = mod.getPurgeJob(first.jobId!)!
    expect(failed.items[0]).toMatchObject({ status: "failed" })
    expect(has("projects", "id", p.id)).toBe(false)
    expect(existsSync(p.path)).toBe(true)
    // simulate the restart: the job was still open
    const reopened = { ...failed, finishedAt: null, items: failed.items.map((item) => ({ ...item, status: "pending" as const })) }
    sql().prepare("UPDATE hub_runtime SET value = ? WHERE key = ?").run(JSON.stringify([reopened]), mod.PURGE_JOBS_KEY)
    const logged: string[] = []
    await mod.resumeProjectPurges({ ...deps, log: (line) => logged.push(line) })
    expect(existsSync(p.path)).toBe(false)
    expect(existsSync(p.worktree)).toBe(false)
    expect(mod.getPurgeJob(first.jobId!)!.items[0]).toMatchObject({ status: "done" })
    // the database step was done before the restart and is not run again
    expect(logged.filter((line) => line.includes("project row"))).toEqual([])
    // a further resume of the finished job does nothing
    const before = JSON.stringify(mod.getPurgeJob(first.jobId!))
    await mod.resumeProjectPurges(deps)
    expect(JSON.stringify(mod.getPurgeJob(first.jobId!))).toBe(before)
  })

  it("the router: owner only, and the typed confirmation is checked on the server", async () => {
    const { projectsRouter } = await import("../../trpc/routers/projects")
    const { createHeadlessContext } = await import("../../trpc/index")
    const id = addProject(folder(ws("routed")), "Routed")
    const agent = projectsRouter.createCaller({ ...createHeadlessContext("test"), identity: { kind: "agent", tokenId: "t", scopes: ["*"] } } as never)
    await expect(agent.purgeMany({ ids: [id], confirm: "1" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(agent.purgePlan({ ids: [id] })).rejects.toMatchObject({ code: "FORBIDDEN" })
    const restricted = projectsRouter.createCaller({
      ...createHeadlessContext("test"), identity: { kind: "device", deviceId: "d1" },
      deviceRoleValue: { preset: "custom", permissions: { areas: { projects: "full", files: "full" }, fileScope: "files-and-projects" } },
    } as never)
    await expect(restricted.purgeMany({ ids: [id], confirm: "1" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    const owner = projectsRouter.createCaller(createHeadlessContext("test"))
    await expect(owner.purgeMany({ ids: [id], confirm: "7" })).rejects.toMatchObject({ code: "BAD_REQUEST" })
    expect(has("projects", "id", id)).toBe(true)
  }, 60_000)

  it("stripIds removes ids from nested lists and keys", () => {
    expect(mod.stripIds({ order: ["a", "b"], map: { a: 1, c: 2 } }, new Set(["a"]))).toEqual({ order: ["b"], map: { c: 2 } })
  })
})
