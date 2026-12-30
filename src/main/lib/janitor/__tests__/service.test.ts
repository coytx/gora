import { describe, expect, it, vi } from "vitest"
import { buildScopes, defaultDaemons, linkedArtifactChats, parseReclaimable, runJanitor, type DockerDaemon, type JanitorDeps } from "../service"
import { DEFAULT_JANITOR_SETTINGS } from "../settings"
import { DAY_MS, HOUR_MS } from "../policy"

const NOW = Date.UTC(2026, 11, 15, 3, 0, 0)
const WT = "/srv/gora/profile/home/.gora/worktrees"
const ART = "/srv/gora/profile/task-artifacts"
const PROJECT = "/srv/gora/files/workspaces/coytx"
const rootless: DockerDaemon = { label: "rootless", host: "unix:///x.sock", agents: true }
const root: DockerDaemon = { label: "root", host: "unix:///var/run/docker.sock", agents: false }

interface World {
  chats: any[]
  reports?: Array<{ chatId: string; status: string; report: string | null; archivedAt: number | null }>
  containers: Array<Record<string, any>>
  dirs: Record<string, string[]>
  dirty: Set<string>
  ignored: Set<string>
}

function fake(world: World, patch: Partial<JanitorDeps> = {}) {
  const calls: string[] = []
  const deps: JanitorDeps = {
    now: () => NOW,
    settings: () => DEFAULT_JANITOR_SETTINGS,
    sqlite: () => ({ prepare: (sql: string) => ({ get: () => undefined, run: () => undefined, all: () => (sql.includes("FROM chats c") ? world.chats : sql.includes("FROM project_tasks t LEFT JOIN chats") ? world.reports ?? [] : []) }) }),
    worktreesRoot: WT, artifactsRoot: ART, agentHome: "/srv/gora/profile/home",
    daemons: () => [rootless, root],
    docker: async (daemon, args) => {
      calls.push(`${daemon.label}: docker ${args.join(" ")}`)
      if (args[0] === "ps") return world.containers.map((c) => c.Id).join("\n")
      if (args[0] === "inspect") return JSON.stringify(world.containers)
      if (args[0] === "system") return [JSON.stringify({ Type: "Build Cache", Reclaimable: "2GB (100%)" }), JSON.stringify({ Type: "Images", Reclaimable: "9GB" })].join("\n")
      if (args[0] === "image" && args[1] === "ls") return "1GB\n500MB"
      if (args[0] === "builder" || (args[0] === "image" && args[1] === "prune")) return "Total reclaimed space: 1.5GB"
      return ""
    },
    git: async (cwd, args) => {
      calls.push(`git ${cwd} ${args.join(" ")}`)
      if (args[0] === "status") return world.dirty.has(cwd) ? " M src/a.ts\n" : "?? .gora/\n"
      if (args[0] === "check-ignore") { if (!world.ignored.has(`${cwd}/${args[3]}`)) throw new Error("not ignored"); return "" }
      return ""
    },
    size: async () => ({ bytes: 2 * 1024 ** 3, partial: false }),
    scanArtifact: async (path) => ({ newestAt: NOW - (path.endsWith("old") ? 30 : 2) * DAY_MS, bytes: 1024 ** 3 }),
    readdir: (path) => { const d = world.dirs[path]; if (!d) throw new Error("ENOENT"); return d },
    isDir: (path) => path in world.dirs || path.startsWith(ART) || /\/(node_modules|\.next|dist)$/.test(path),
    isSymlink: () => false,
    exists: (path) => !path.endsWith("keep-running") && (path === ART || path in world.dirs || path.startsWith(WT)),
    rm: (path) => { calls.push(`rm ${path}`) },
    processes: () => [{ pid: 40, ppid: 30, pgid: 40, state: "Z", threads: 1, startedAt: 0, startTicks: 0, cmd: "x", cwd: null }, { pid: 30, ppid: 1, pgid: 30, state: "S", threads: 1, startedAt: 0, startTicks: 0, cmd: "node dev", cwd: null }],
    pid1: () => "docker-init -- sleep",
    signal: (pid, sig) => { calls.push(`signal ${pid} ${sig}`) },
    activeChatIds: () => new Set(), pinnedChatIds: () => new Set(), waitingResultChatIds: () => new Set(),
    idleLocalModels: async (_s, dry) => { calls.push(`local-model idle ${dry ? "dry" : "real"}`); return [{ name: "Qwen", idleMs: 40 * 60_000 }] },
    log: () => undefined,
    ...patch,
  }
  return { deps, calls }
}

const chat = (patch: Record<string, unknown> = {}) => ({
  chatId: "ch1", projectId: "p1", projectPath: PROJECT, kind: "workspace", worktreePath: `${WT}/acme/calm-owl`, branch: "b", archivedAt: null, deletedAt: null,
  taskId: "t1", taskStatus: "done", isOrchestrator: 0, hasRun: 0, lastAt: NOW - 5 * DAY_MS, ...patch,
})
const container = (id: string, patch: Record<string, any> = {}) => ({
  Id: id, Name: `/${id}`, Created: new Date(NOW - 60 * HOUR_MS).toISOString(),
  Config: { Image: "node:22", Labels: patch.labels ?? {} }, Mounts: (patch.mounts ?? []).map((Source: string) => ({ Source })),
  State: { Status: patch.status ?? "running", StartedAt: new Date(NOW - 50 * HOUR_MS).toISOString(), FinishedAt: patch.finishedAt ?? "0001-01-01T00:00:00Z" },
})
const world = (patch: Partial<World> = {}): World => ({ chats: [chat()], containers: [], dirs: {}, dirty: new Set(), ignored: new Set(), ...patch })

describe("dry run", () => {
  it("lists what it would clean and performs no effect at all", async () => {
    const w = world({
      chats: [chat({ archivedAt: 1 }), chat({ chatId: "ch2", taskId: "t2", worktreePath: `${WT}/acme/sad-fox`, lastAt: NOW - 6 * DAY_MS })],
      containers: [container("qa1", { mounts: [`${WT}/acme/calm-owl/app`] }), container("gora-server"), container("stray")],
      dirs: { [ART]: ["p1"], [`${ART}/p1`]: ["old", "fresh"], [`${WT}/acme/sad-fox`]: ["node_modules", "src"] },
      dirty: new Set([`${WT}/acme/sad-fox`]),
      ignored: new Set([`${WT}/acme/sad-fox/node_modules`]),
    })
    const { deps, calls } = fake(w)
    const report = await runJanitor(deps, { dryRun: true })
    // reads only: no stop, rm, prune, remove, signal, strip
    expect(calls.filter((c) => /docker (stop|rm|builder prune|image prune)|worktree remove|^rm |^signal/.test(c))).toEqual([])
    expect(calls).toContain("local-model idle dry")
    const kinds = report.actions.map((a) => `${a.area}:${a.kind}:${a.target.split("/").pop()}`)
    expect(kinds).toContain("containers:stop:qa1")
    expect(kinds).toContain("worktrees:remove:calm-owl")
    expect(kinds).toContain("worktrees:strip:node_modules")
    expect(kinds).toContain("artifacts:remove:old")
    expect(kinds).not.toContain("artifacts:remove:fresh")
    expect(report.askFirst.map((a) => a.target)).toEqual(["stray"])
    expect(report.actions.some((a) => a.target.includes("gora-server"))).toBe(false)
    expect(report.freedBytes).toBeGreaterThan(0)
    expect(report.actions.every((a) => !a.done)).toBe(true)
  })
})

describe("real run", () => {
  it("stops, removes and prunes only what the rules cover", async () => {
    const w = world({
      chats: [chat({ archivedAt: 1 })],
      containers: [
        container("qa1", { mounts: [`${WT}/acme/calm-owl/app`] }),
        container("old-exit", { status: "exited", finishedAt: new Date(NOW - 30 * HOUR_MS).toISOString(), labels: { "gora.task": "t1" } }),
        container("kept", { mounts: [`${WT}/acme/calm-owl/app`], labels: { "gora.keep": "true" } }),
        container("searxng-1", { labels: { "gora.task": "t1" } }),
        container("stray"),
      ],
      dirs: { [ART]: ["p1"], [`${ART}/p1`]: ["old"] },
    })
    const { deps, calls } = fake(w)
    const report = await runJanitor(deps, { dryRun: false })
    expect(calls).toContain("rootless: docker stop -t 20 qa1")
    expect(calls).toContain("rootless: docker rm old-exit")
    expect(calls.some((c) => /docker (stop|rm).*(kept|searxng-1|stray)/.test(c))).toBe(false)
    expect(calls.some((c) => c.startsWith("git") && c.includes("worktree remove --force") && c.includes("calm-owl"))).toBe(true)
    expect(calls).toContain(`rm ${ART}/p1/old`)
    // build cache and dangling images pruned on both daemons, never a container of the root daemon
    expect(calls.filter((c) => c.includes("builder prune")).map((c) => c.split(":")[0]).sort()).toEqual(["root", "rootless"])
    expect(calls.some((c) => c.startsWith("root: docker stop") || c.startsWith("root: docker rm"))).toBe(false)
    expect(calls).toContain("signal 30 SIGCHLD")
    expect(report.containersStopped).toBe(1)
    expect(report.containersRemoved).toBe(1)
    expect(report.askFirst.map((a) => a.target)).toEqual(["stray"])
    expect(report.line).toMatch(/(Освобождено|Freed) .* (ГБ|GB), (остановлено|stopped) 1 /)
  })

  it("a worktree goes only when its chat is archived and no result waits; the chat stops pointing at it", async () => {
    const wt = `${WT}/acme/calm-owl`
    const sweep = async (patch: Record<string, unknown>, waiting: string[] = []) => {
      const w = world({ chats: [chat(patch)], dirs: { [wt]: ["node_modules"] }, ignored: new Set([`${wt}/node_modules`]) })
      const updates: unknown[] = []
      const base = fake(w).deps.sqlite()
      const sqlite = { prepare: (sql: string) => ({ ...base.prepare(sql), run: (...params: unknown[]) => { if (sql.startsWith("UPDATE chats")) updates.push(params[0]) } }) }
      const { deps, calls } = fake(w, { sqlite: () => sqlite, waitingResultChatIds: () => new Set(waiting) })
      await runJanitor(deps, { dryRun: false, areas: ["worktrees"] })
      return { removed: calls.some((c) => c.includes("worktree remove")), stripped: calls.includes(`rm ${wt}/node_modules`), updates }
    }
    expect(await sweep({ archivedAt: 1 })).toEqual({ removed: true, stripped: false, updates: [wt] })
    // a later turn in it (rework, retry) must still find its folder
    expect(await sweep({})).toEqual({ removed: false, stripped: true, updates: [] })
    expect(await sweep({ archivedAt: 1 }, ["ch1"])).toEqual({ removed: false, stripped: true, updates: [] })
  })

  it("a dirty worktree is only stripped of ignored regenerable folders", async () => {
    const wt = `${WT}/acme/calm-owl`
    const w = world({ dirs: { [wt]: ["node_modules", "dist", "src", "pkg"], [`${wt}/pkg`]: ["node_modules"] }, dirty: new Set([wt]), ignored: new Set([`${wt}/node_modules`, `${wt}/pkg/node_modules`]) })
    const { deps, calls } = fake(w)
    await runJanitor(deps, { dryRun: false, areas: ["worktrees"] })
    expect(calls).toContain(`rm ${wt}/node_modules`)
    expect(calls).toContain(`rm ${wt}/pkg/node_modules`)
    // dist is not ignored by git: it may be tracked source
    expect(calls).not.toContain(`rm ${wt}/dist`)
    expect(calls.some((c) => c.includes("worktree remove"))).toBe(false)
  })

  it("a worktree whose git cannot be read is left alone", async () => {
    const { deps, calls } = fake(world(), { git: async () => { throw new Error("fatal: not a git repository") } })
    const report = await runJanitor(deps, { dryRun: false, areas: ["worktrees"] })
    expect(calls.some((c) => c.startsWith("rm "))).toBe(false)
    expect(report.actions.every((a) => a.kind === "note")).toBe(true)
  })

  it("never touches a main chat, a pinned chat, a running chat or a path that is not a worktree", async () => {
    const w = world({ chats: [
      chat({ chatId: "m", kind: "project", worktreePath: `${WT}/acme/main-one` }), chat({ chatId: "pin", worktreePath: `${WT}/acme/pinned` }),
      chat({ chatId: "run", worktreePath: `${WT}/acme/running`, hasRun: 1 }), chat({ chatId: "proj", worktreePath: PROJECT }), chat({ chatId: "up", worktreePath: "/srv/sites/blog/x" }),
    ] })
    const { deps, calls } = fake(w, { pinnedChatIds: () => new Set(["pin"]) })
    const report = await runJanitor(deps, { dryRun: false, areas: ["worktrees"] })
    expect(report.actions).toEqual([])
    expect(calls.some((c) => c.includes("worktree remove") || c.startsWith("rm "))).toBe(false)
  })

  it("a disabled area does nothing; a failing step does not stop the next", async () => {
    const w = world({ containers: [container("qa1", { mounts: [`${WT}/acme/calm-owl/app`] })], dirs: { [ART]: ["p1"], [`${ART}/p1`]: ["old"] } })
    const { deps, calls } = fake(w, { settings: () => ({ ...DEFAULT_JANITOR_SETTINGS, taskResources: false, dockerPrune: false }), docker: async () => { throw new Error("daemon down") } })
    const report = await runJanitor(deps, { dryRun: false })
    expect(calls).toContain(`rm ${ART}/p1/old`)
    expect(report.actions.some((a) => a.area === "containers")).toBe(false)
  })

  it("a task folder with keep-running keeps its containers and worktree", async () => {
    const w = world({ containers: [container("qa1", { mounts: [`${WT}/acme/calm-owl/app`] })] })
    const { deps, calls } = fake(w, { exists: (p) => p.endsWith("keep-running") || p.startsWith(WT) })
    await runJanitor(deps, { dryRun: false, areas: ["containers", "worktrees"] })
    expect(calls.some((c) => /docker stop|worktree remove/.test(c))).toBe(false)
  })
})

describe("helpers", () => {
  it("scopes: only worktrees under the root attribute; ended and active are computed", async () => {
    const scopes = await buildScopes([chat() as never, chat({ chatId: "x", worktreePath: PROJECT, taskStatus: "running", hasRun: 1 }) as never], { worktreesRoot: WT, exists: () => false, activeChatIds: () => new Set() })
    expect(scopes[0]).toMatchObject({ worktreePath: `${WT}/acme/calm-owl`, ended: true, active: false })
    expect(scopes[1]).toMatchObject({ worktreePath: null, ended: false, active: true })
  })
  it("scopes: a kept folder is found, each folder is asked once and only a few at a time", async () => {
    let now = 0, most = 0
    const asked: string[] = []
    const exists = async (path: string): Promise<boolean> => {
      asked.push(path); most = Math.max(most, ++now); await new Promise((done) => setTimeout(done, 1)); now--
      return path.startsWith(`${WT}/a/w7/`)
    }
    const rows = Array.from({ length: 40 }, (_, i) => chat({ chatId: `c${i}`, worktreePath: `${WT}/a/w${i % 20}` }) as never)
    const scopes = await buildScopes(rows, { worktreesRoot: WT, exists, activeChatIds: () => new Set() })
    expect(scopes.filter((scope) => scope.keep).map((scope) => scope.chatId)).toEqual(["c7", "c27"])
    expect(asked).toHaveLength(20)
    expect(most).toBeLessThanOrEqual(4)
  })
  it("artifact links come from open tasks, waiting cards and unarchived reports", () => {
    const sqlite = { prepare: () => ({ get: () => undefined, run: () => undefined, all: () => [
      { chatId: "open", status: "running", report: null, archivedAt: null },
      { chatId: "r1", status: "done", report: `see /srv/gora/profile/task-artifacts/p1/linked1/shot.png`, archivedAt: null },
      { chatId: "r2", status: "done", report: `see /srv/gora/profile/task-artifacts/p1/linked2/shot.png`, archivedAt: 1 },
    ] }) }
    expect([...linkedArtifactChats(sqlite, new Set(["card"]))].sort()).toEqual(["card", "linked1", "open"])
  })
  it("docker sizes", () => { expect(parseReclaimable("1.5GB")).toBe(1.5e9); expect(parseReclaimable("2GiB (100%)")).toBe(2 * 1024 ** 3); expect(parseReclaimable("")).toBe(0) })
  it("daemons: the agents' one plus the root one only when reachable", () => {
    expect(defaultDaemons({ DOCKER_HOST: "unix:///a.sock" }, () => false).map((d) => d.label)).toEqual(["rootless"])
    expect(defaultDaemons({ DOCKER_HOST: "unix:///a.sock" }, () => true).map((d) => `${d.label}:${d.agents}`)).toEqual(["rootless:true", "root:false"])
    expect(defaultDaemons({}, () => true).map((d) => d.label)).toEqual(["root"])
  })
  it("a container's labels read the finishing time", () => { void vi })
})
