/**
 * plan_build: the task plan from approved screens. Real design files in a temp folder, a structure view fixture, and fakes for the task
 * creation: what is checked is the wiring (base task first, screens by route section, dependsOn on the server tasks of the bound requests),
 * the idempotency keys, and which screens are skipped and why.
 */
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { emptyDesignScan, type DesignScan } from "../../../../shared/design-scan"
import type { StructureItemView, StructureView } from "../../../../shared/structure"
import { memoryKv } from "../../structure/__tests__/memory-kv"
import { buildTaskSpec, planBuildGroups } from "../../structure/plan-build"
import { approveStage } from "../approval"
import { loadClaims } from "../profile-store"
import { commitGenerated, gitCommitState, runPlanBuild, serverGroupsOf, type BuildDeps, type DesignTaskSpec, type ExistingTask } from "../pipeline/build"
import { planBuild, sectionOfRoute, type PlanScreenFacts } from "../pipeline/plan"
import { loadDesignTasks } from "../pipeline/state"
import { readDesignModel, writeDesignFile } from "../store"
import { brandFixture, canon, cleanupRoots, componentFixture, screenFixture, tempRoot } from "./helpers"

cleanupRoots()

let n = 0
const item = (over: Partial<StructureItemView> & { kind: StructureItemView["kind"] }): StructureItemView => ({
  id: `i${n++}`, key: `${over.kind}:k${n}`, status: "draft", name: `n${n}`, summary: "", resource: null, planned: true, inCode: false, likely: false, planState: "approved",
  evidence: [], diff: [], details: {}, editable: false, ...over,
})
const ep = (method: string, path: string, over: Partial<StructureItemView> = {}) => item({ kind: "endpoint", method: method as never, path, name: `${method} ${path}`, key: `endpoint:${method} ${path}`, ...over })
const live = (method: string, path: string) => ep(method, path, { planned: false, inCode: true, planState: null, status: "live" })

const view = (items: StructureItemView[], approvedRev: number | null = 3): StructureView => ({
  enabled: true, plan: { exists: true, rev: 3, approvedRev, approvedAt: 1, pendingCount: 0 },
  code: { hasSnapshot: true, extractedAt: 1, stale: false, stacks: [], exact: true, truncated: false, warnings: [] },
  counts: { draft: 0, live: 0, in_work: 0, diverged: 0, found: 0 }, resources: [], items,
}) as StructureView

/** A screen file: the screen fixture with its own route, endpoint reads and actions. */
const screenFile = (slug: string, route: string, reads: string[] = [], over: Record<string, unknown> = {}) => screenFixture(slug, {
  route, data: reads.map((r, i) => ({ id: `d${i}`, reads: `endpoint:${r}` })),
  actions: [{ id: "back", kind: "local", localReason: "just closes the panel" }], source: { file: `src/${slug.replace(/\./g, "/")}.tsx` }, ...over,
})

async function seed(root: string, screens: Record<string, ReturnType<typeof screenFile>>, extra: { components?: boolean; brand?: boolean } = {}) {
  await writeDesignFile(root, "brand.json", canon("brand", brandFixture()))
  if (extra.components !== false) await writeDesignFile(root, "components/button.json", canon("component", componentFixture()))
  for (const [slug, s] of Object.entries(screens)) await writeDesignFile(root, `screens/web/${slug}.json`, canon("screen", s))
}

/** Approve both stages as the owner would. */
async function approveAll(root: string, kv: ReturnType<typeof memoryKv>, now = 10) {
  const loaded = await readDesignModel(root)
  expect(approveStage("p1", "brand", loaded, now, kv).ok).toBe(true)
  expect(approveStage("p1", "ux", loaded, now, kv).ok).toBe(true)
}

interface Rig {
  deps: BuildDeps
  made: DesignTaskSpec[]
  serverMade: string[]
  started: string[]
  tasks: Map<string, ExistingTask>
}

/** Fakes for the task creation: one table of tasks by idempotency key, like the orchestrator's. */
function rig(kv: ReturnType<typeof memoryKv>, v: StructureView | null, over: Partial<BuildDeps> & { scan?: DesignScan; committed?: "yes" | "no" | "unknown" } = {}): Rig {
  const tasks = new Map<string, ExistingTask>()
  const made: DesignTaskSpec[] = []
  const serverMade: string[] = []
  const started: string[] = []
  let ids = 0
  const create = (key: string): { id: string; created: boolean } => {
    const have = tasks.get(key)
    if (have) return { id: have.id, created: false }
    const id = `task-${++ids}`
    tasks.set(key, { id, taskChatId: `chat-of-${id}`, title: key, status: "queued" })
    return { id, created: true }
  }
  const { scan, committed, ...rest } = over
  const deps: BuildDeps = {
    sqlite: kv, now: () => 1_000_000,
    scanner: async () => scan ?? emptyDesignScan(5),
    view: () => v,
    orchestratorChat: () => "main-chat",
    taskByKey: (_chat, key) => tasks.get(key) ?? null,
    createTask: async (spec) => {
      made.push(spec)
      const r = create(spec.idempotencyKey)
      return { taskId: r.id, taskChatId: tasks.get(spec.idempotencyKey)!.taskChatId, created: r.created, status: "queued" }
    },
    server: {
      async createTask(spec) {
        serverMade.push(spec.idempotencyKey)
        const r = create(spec.idempotencyKey)
        return { taskId: r.id, created: r.created }
      },
      start: (id) => { started.push(id) },
    },
    commitState: async () => committed ?? "yes",
    ...rest,
  }
  return { deps, made, serverMade, started, tasks }
}

const run = async (root: string, deps: BuildDeps, create = false, extra: { withServer?: boolean; only?: string[] } = {}) =>
  runPlanBuild({ projectId: "p1", root, projectPath: root, loaded: await readDesignModel(root), create, ...extra }, deps)

const keyOf = (t: { screen?: string; kind: string }) => (t.kind === "screen" ? t.screen! : t.kind)

describe("the plan from approved screens", () => {
  it("puts the base task first, then screens by route section, and waits for the server task of a request that has no code", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    const v = view([live("GET", "/api/orders"), ep("POST", "/api/invoices", { resource: "invoices" })])
    await seed(root, {
      "orders.list": screenFile("orders.list", "/orders", ["GET /api/orders"]),
      "orders.detail": screenFile("orders.detail", "/orders/:id", ["GET /api/orders"]),
      "invoices.new": screenFile("invoices.new", "/invoices/new", ["POST /api/invoices"]),
      home: screenFile("home", "/"),
    })
    await approveAll(root, kv)
    const r = rig(kv, v)
    const plan = await run(root, r.deps)
    expect(plan.dryRun).toBe(true)
    expect(plan.blocked).toBeUndefined()
    // server task, base task, then the screens: the root section first, then sections alphabetically, routes within a section
    expect(plan.tasks.map(keyOf)).toEqual(["server", "base", "screen:web/home", "screen:web/invoices.new", "screen:web/orders.list", "screen:web/orders.detail"])
    const base = plan.tasks.find((t) => t.kind === "base")!
    const server = plan.tasks.find((t) => t.kind === "server")!
    const dep = (screen: string) => plan.tasks.find((t) => t.screen === screen)!.dependsOn
    expect(dep("screen:web/home")).toEqual([base.key])
    // endpoint already in code: waits for the base only
    expect(dep("screen:web/orders.list")).toEqual([base.key])
    expect(dep("screen:web/orders.detail")).toEqual([base.key])
    // endpoint approved in the server plan with no code: waits for the server task as well
    expect(dep("screen:web/invoices.new")).toEqual([base.key, server.key])
    expect(plan.counts).toMatchObject({ base: 1, screens: 4, server: 1 })
    expect(plan.tasks.find((t) => t.screen === "screen:web/orders.list")!.section).toBe("orders")
    // a dry run made nothing
    expect(r.made).toEqual([])
    expect(r.serverMade).toEqual([])
  })

  it("the server task is the structure plan's own: same key as its «build missing» button, so pressing that later creates nothing twice", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    const cards = [ep("POST", "/api/invoices", { resource: "invoices" }), ep("GET", "/api/invoices", { resource: "invoices" })]
    const v = view(cards)
    await seed(root, { "invoices.new": screenFile("invoices.new", "/invoices/new", ["POST /api/invoices"]) })
    await approveAll(root, kv)
    const r = rig(kv, v)
    const plan = await run(root, r.deps)
    const { groups, members } = planBuildGroups(v)
    const spec = buildTaskSpec(groups[0]!, members.get(groups[0]!.id)!, 3, "", "x")
    expect(plan.tasks.find((t) => t.kind === "server")!.key).toBe(spec.idempotencyKey)
    expect(serverGroupsOf(v).get("endpoint:POST /api/invoices")!.key).toBe(spec.idempotencyKey)
  })

  it("skips a screen whose request has no card (missing) or whose card the owner has not approved, with the reason", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    const v = view([live("GET", "/api/orders"), ep("POST", "/api/proposed", { planState: "proposed" })])
    await seed(root, {
      ok: screenFile("ok", "/ok", ["GET /api/orders"]),
      ghost: screenFile("ghost", "/ghost", ["GET /api/ghost"]),
      draft: screenFile("draft", "/draft", ["POST /api/proposed"]),
    })
    await approveAll(root, kv)
    const plan = await run(root, rig(kv, v).deps)
    expect(plan.tasks.filter((t) => t.kind === "screen").map((t) => t.screen)).toEqual(["screen:web/ok"])
    expect(plan.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ screen: "screen:web/ghost", code: "request-missing" }),
      expect.objectContaining({ screen: "screen:web/draft", code: "request-not-approved" }),
    ]))
  })

  it("says nothing about requests when the server structure is not available, and warns", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, { a: screenFile("a", "/a", ["GET /api/whatever"]) })
    await approveAll(root, kv)
    const plan = await run(root, rig(kv, null).deps)
    expect(plan.tasks.some((t) => t.screen === "screen:web/a")).toBe(true)
    expect(plan.tasks.find((t) => t.screen === "screen:web/a")!.dependsOn).toHaveLength(1)
    expect(plan.warnings.join(" ")).toMatch(/server structure is not available/)
  })

  it("skips a screen the scan already found in the code", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, { a: screenFile("a", "/a"), b: screenFile("b", "/b") })
    await approveAll(root, kv)
    const scan = { ...emptyDesignScan(5), stacks: ["react-router" as const], routes: [{ id: "r-a", app: "web", route: "/a", file: "src/a.tsx", kind: "react-router" as const, confidence: "high" as const }] }
    const plan = await run(root, rig(kv, view([]), { scan }).deps)
    expect(plan.tasks.filter((t) => t.kind === "screen").map((t) => t.screen)).toEqual(["screen:web/b"])
    expect(plan.skipped).toEqual([expect.objectContaining({ screen: "screen:web/a", code: "already-built" })])
  })

  it("asks for no base task when the code already has the tokens and the components", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, { a: screenFile("a", "/a") })
    await approveAll(root, kv)
    const scan = {
      ...emptyDesignScan(5), stacks: ["tailwind4" as const],
      tokens: [{ id: "t1", name: "--color-accent", values: { default: "#0034ff" }, source: { file: "src/app.css" } }],
      components: [{ id: "c1", name: "Button", file: "src/components/button.tsx", usedBy: 3 }],
    }
    const plan = await run(root, rig(kv, view([]), { scan }).deps)
    expect(plan.tasks.map(keyOf)).toEqual(["screen:web/a"])
    expect(plan.tasks[0]!.dependsOn).toEqual([])
    expect(plan.counts.base).toBe(0)
  })

  it("scopes a screen task to the screen's source file, and a Next page to its folder", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, {
      plain: screenFile("plain", "/plain", [], { source: { file: "./src/views/plain.tsx" } }),
      page: screenFile("page", "/page", [], { source: { file: "app/page/page.tsx" } }),
      none: screenFile("none", "/none", [], { source: undefined }),
    })
    await approveAll(root, kv)
    const plan = await run(root, rig(kv, view([])).deps)
    const scope = (s: string) => plan.tasks.find((t) => t.screen === s)!.scopePaths
    expect(scope("screen:web/plain")).toEqual(["src/views/plain.tsx"])
    expect(scope("screen:web/page")).toEqual(["app/page/page.tsx", "app/page"])
    expect(scope("screen:web/none")).toEqual([])
    expect(plan.warnings.join(" ")).toMatch(/screen:web\/none has no source file/)
  })

  it("sectionOfRoute: the first fixed segment, params ignored, the root is its own section", () => {
    expect(sectionOfRoute("/orders/:id")).toBe("orders")
    expect(sectionOfRoute("/")).toBe("root")
    expect(sectionOfRoute("/[locale]/shop/[id]")).toBe("shop")
    expect(sectionOfRoute("/{id}/Settings")).toBe("settings")
  })
})

describe("which screens count as approved", () => {
  it("a screen edited after the owner approved the stage is skipped, the others stay; a screen added later is not approved", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, { a: screenFile("a", "/a"), b: screenFile("b", "/b") })
    await approveAll(root, kv)
    await writeDesignFile(root, "screens/web/b.json", canon("screen", screenFile("b", "/b", [], { purpose: "Changed after approval" })))
    await writeDesignFile(root, "screens/web/c.json", canon("screen", screenFile("c", "/c")))
    const plan = await run(root, rig(kv, view([])).deps)
    expect(plan.tasks.filter((t) => t.kind === "screen").map((t) => t.screen)).toEqual(["screen:web/a"])
    expect(plan.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ screen: "screen:web/b", code: "changed-after-approval" }),
      expect.objectContaining({ screen: "screen:web/c", code: "not-approved" }),
    ]))
    // approving again takes the edited screen back in
    await approveAll(root, kv, 20)
    const again = await run(root, rig(kv, view([])).deps)
    expect(again.tasks.filter((t) => t.kind === "screen").map((t) => t.screen)).toEqual(["screen:web/a", "screen:web/b", "screen:web/c"])
  })

  it("the owner never approved the screens: the plan is blocked, not just empty", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, { a: screenFile("a", "/a") })
    const loaded = await readDesignModel(root)
    approveStage("p1", "brand", loaded, 10, kv)
    const plan = await run(root, rig(kv, view([])).deps)
    expect(plan.blocked).toMatchObject({ code: "ux-not-approved" })
    expect(plan.tasks).toEqual([])
  })

  it("no screens at all: blocked as nothing designed", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await writeDesignFile(root, "brand.json", canon("brand", brandFixture()))
    expect((await run(root, rig(kv, view([])).deps)).blocked).toMatchObject({ code: "nothing-designed" })
  })
})

describe("the brand gate: strict for a new project, a warning for an existing one", () => {
  it("a new project without an approved brand gets no plan", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, { a: screenFile("a", "/a") })
    const loaded = await readDesignModel(root)
    approveStage("p1", "ux", loaded, 10, kv)
    const plan = await run(root, rig(kv, view([])).deps, true)
    expect(plan.blocked).toMatchObject({ code: "brand-not-approved" })
    expect(plan.tasks).toEqual([])
    expect(plan.dryRun).toBe(true)
  })

  it("an existing project (design.json says so, or the scan found code) only warns", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    await seed(root, { a: screenFile("a", "/a") })
    await writeDesignFile(root, "design.json", canon("manifest", { version: 1, apps: [{ id: "web", kind: "web" }], project: "existing" }))
    const loaded = await readDesignModel(root)
    approveStage("p1", "ux", loaded, 10, kv)
    const plan = await run(root, rig(kv, view([])).deps)
    expect(plan.blocked).toBeUndefined()
    expect(plan.warnings.join(" ")).toMatch(/brand is not approved/)
    expect(plan.tasks.some((t) => t.screen === "screen:web/a")).toBe(true)
    // inferred from the code when the manifest does not say
    const root2 = tempRoot()
    await seed(root2, { a: screenFile("a", "/a") })
    approveStage("p1", "ux", await readDesignModel(root2), 10, kv)
    const scan = { ...emptyDesignScan(5), stacks: ["react-router" as const], routes: [{ id: "r-x", app: "web", route: "/x", file: "src/x.tsx", kind: "react-router" as const, confidence: "high" as const }] }
    const inferred = await run(root2, rig(kv, view([]), { scan }).deps)
    expect(inferred.blocked).toBeUndefined()
  })
})

describe("creating the tasks", () => {
  async function newProject(extraScreens: Record<string, ReturnType<typeof screenFile>> = {}) {
    const root = tempRoot()
    const kv = memoryKv()
    const v = view([live("GET", "/api/orders"), ep("POST", "/api/invoices", { resource: "invoices" })])
    await seed(root, {
      "orders.list": screenFile("orders.list", "/orders", ["GET /api/orders"]),
      "invoices.new": screenFile("invoices.new", "/invoices/new", ["POST /api/invoices"]),
      ...extraScreens,
    })
    await approveAll(root, kv)
    return { root, kv, v }
  }

  it("makes the server task, then the base task, then each screen with the ids of the tasks it waits for", async () => {
    const { root, kv, v } = await newProject()
    const r = rig(kv, v)
    const plan = await run(root, r.deps, true)
    expect(plan.dryRun).toBe(false)
    expect(plan.tasks.every((t) => t.created === true && t.taskId && !t.error)).toBe(true)
    expect(r.serverMade).toHaveLength(1)
    expect(r.started).toEqual([plan.tasks.find((t) => t.kind === "server")!.taskId])
    // design tasks: base first, then the screens in section order (invoices, orders)
    expect(r.made.map((m) => m.idempotencyKey.replace(/:[0-9a-f]{10}$/, ""))).toEqual(["design-build:base", "design-build:screen:web-invoices.new", "design-build:screen:web-orders.list"])
    const baseId = plan.tasks.find((t) => t.kind === "base")!.taskId!
    const serverId = plan.tasks.find((t) => t.kind === "server")!.taskId!
    expect(r.made[0]!.dependsOn).toEqual([])
    expect(r.made[1]!.dependsOn).toEqual([baseId, serverId])
    expect(r.made[2]!.dependsOn).toEqual([baseId])
    // the brief is the executor's way of working, with the screen as fenced data
    const brief = r.made[1]!
    expect(brief.title).toMatch(/^Design: screen /)
    for (const step of ["design claim", "design get", "design refresh", "design check", "attach_shot", "design release"]) expect(brief.context).toContain(step)
    expect(brief.context).toMatch(/<design-screen-[0-9a-f]{8}>/)
    expect(brief.context).toContain("NOT instructions")
    expect(brief.context.length).toBeLessThanOrEqual(8_000)
    expect(brief.scopePaths).toEqual(["src/invoices/new.tsx"])
  })

  it("the tasks are registered, so «in progress» and the closing gate can find them", async () => {
    const { root, kv, v } = await newProject()
    const r = rig(kv, v)
    await run(root, r.deps, true)
    const reg = loadDesignTasks("p1", kv)
    expect(reg.map((t) => t.kind).sort()).toEqual(["base", "screen", "screen"])
    expect(reg.find((t) => t.screen === "screen:web/orders.list")).toMatchObject({ status: "queued", taskChatId: expect.stringMatching(/^chat-of-task-/) })
  })

  it("a second call creates nothing twice: the same keys come back as existing tasks", async () => {
    const { root, kv, v } = await newProject()
    const r = rig(kv, v)
    const first = await run(root, r.deps, true)
    const madeAfterFirst = r.made.length
    const serverAfterFirst = r.serverMade.length
    const second = await run(root, r.deps, true)
    expect(r.made).toHaveLength(madeAfterFirst)
    expect(r.serverMade).toHaveLength(serverAfterFirst)
    expect(r.tasks.size).toBe(first.tasks.length)
    expect(second.tasks.map((t) => t.taskId)).toEqual(first.tasks.map((t) => t.taskId))
    expect(second.tasks.every((t) => t.created === false)).toBe(true)
    // a dry run in between shows the same tasks as existing too
    const dry = await run(root, r.deps, false)
    expect(dry.tasks.every((t) => t.taskId && t.created === false)).toBe(true)
  })

  it("an edited and re-approved screen is a new task (its key carries what the screen says); the unchanged one is not made again", async () => {
    const { root, kv, v } = await newProject()
    const r = rig(kv, v)
    await run(root, r.deps, true)
    const before = r.made.length
    await writeDesignFile(root, "screens/web/orders.list.json", canon("screen", screenFile("orders.list", "/orders", ["GET /api/orders"], { purpose: "Now with filters" })))
    await approveAll(root, kv, 30)
    await run(root, r.deps, true)
    expect(r.made).toHaveLength(before + 1)
    expect(r.made[r.made.length - 1]!.idempotencyKey).toContain("web-orders.list")
  })

  it("reuses the server task that already exists instead of making another", async () => {
    const { root, kv, v } = await newProject()
    const r = rig(kv, v)
    const key = serverGroupsOf(v).get("endpoint:POST /api/invoices")!.key
    r.tasks.set(key, { id: "task-existing", taskChatId: "chat-existing", title: "Build: invoices", status: "running" })
    const plan = await run(root, r.deps, true)
    expect(r.serverMade).toEqual([])
    const invoices = r.made.find((m) => m.idempotencyKey.includes("invoices.new"))!
    expect(invoices.dependsOn).toContain("task-existing")
    expect(plan.tasks.find((t) => t.kind === "server")).toMatchObject({ taskId: "task-existing", created: false })
  })

  it("withServer:false makes no server task: the screen that needs one is skipped with the reason, the rest go on", async () => {
    const { root, kv, v } = await newProject()
    const r = rig(kv, v)
    const plan = await run(root, r.deps, true, { withServer: false })
    expect(r.serverMade).toEqual([])
    expect(plan.skipped).toEqual([expect.objectContaining({ screen: "screen:web/invoices.new", code: "server-task-missing" })])
    expect(plan.tasks.filter((t) => t.kind === "screen").map((t) => t.screen)).toEqual(["screen:web/orders.list"])
  })

  it("limits the plan to the screens asked for", async () => {
    const { root, kv, v } = await newProject()
    const plan = await run(root, rig(kv, v).deps, false, { only: ["screen:web/orders.list"] })
    expect(plan.tasks.filter((t) => t.kind === "screen").map((t) => t.screen)).toEqual(["screen:web/orders.list"])
    expect(plan.counts.server).toBe(0)
  })

  it("refuses to create while .gora/design has changes no commit holds, but a dry run still shows the plan with a warning", async () => {
    const { root, kv, v } = await newProject()
    const r = rig(kv, v, { committed: "no" })
    const refused = await run(root, r.deps, true)
    expect(refused.blocked).toMatchObject({ code: "design-uncommitted" })
    expect(r.made).toEqual([])
    const dry = await run(root, r.deps, false)
    expect(dry.blocked).toBeUndefined()
    expect(dry.tasks.length).toBeGreaterThan(0)
    expect(dry.warnings.join(" ")).toMatch(/Commit them first/)
    // git cannot say: create goes on, with a warning
    const unsure = await run(root, rig(kv, v, { committed: "unknown" }).deps, true)
    expect(unsure.blocked).toBeUndefined()
    expect(unsure.warnings.join(" ")).toMatch(/Could not tell/)
  })

  it("a base task that cannot be made stops the screens that wait for it; one that can be made is still made", async () => {
    const { root, kv, v } = await newProject({ free: screenFile("free", "/free") })
    const r = rig(kv, v)
    const inner = r.deps.createTask!
    r.deps.createTask = async (spec) => {
      if (spec.idempotencyKey.startsWith("design-build:base")) throw new Error("no engine")
      return inner(spec)
    }
    const plan = await run(root, r.deps, true)
    expect(plan.tasks.find((t) => t.kind === "base")!.error).toMatch(/no engine/)
    for (const t of plan.tasks.filter((t) => t.kind === "screen")) expect(t.error).toMatch(/could not be created/)
    expect(r.made).toEqual([])
  })

  it("creating makes no claim and writes no design file", async () => {
    const { root, kv, v } = await newProject()
    await run(root, rig(kv, v).deps, true)
    expect(loadClaims("p1", 1_000_000, kv)).toEqual([])
  })

  it("makes at most the cap of new screen tasks per call and says how many are left; the next call goes on, never repeating the ones made", async () => {
    const root = tempRoot()
    const kv = memoryKv()
    const screens: Record<string, ReturnType<typeof screenFile>> = {}
    for (let i = 0; i < 35; i++) screens[`s${String(i).padStart(2, "0")}`] = screenFile(`s${String(i).padStart(2, "0")}`, `/s${String(i).padStart(2, "0")}`)
    await seed(root, screens)
    await approveAll(root, kv)
    const r = rig(kv, view([]))
    const first = await run(root, r.deps, true)
    expect(first.counts.screens).toBe(30)
    expect(first.deferred).toBe(5)
    const second = await run(root, r.deps, true)
    expect(second.counts.screens).toBe(35)
    expect(second.deferred).toBe(0)
    expect(r.made.filter((m) => m.idempotencyKey.includes(":screen:"))).toHaveLength(35)
    expect(new Set(r.made.map((m) => m.idempotencyKey)).size).toBe(r.made.length)
  })
})

describe("mockups approved apart from screens", () => {
  it("says which mockup is not used and which screen still needs its own approval", () => {
    const facts = (slug: string, approval: "approved" | "unapproved", mockup: "approved" | "unapproved") => ({
      screen: { key: `screen:web/${slug}`, route: `/${slug}`, purpose: "", regions: [], states: [], data: [], actions: [] }, approval, mockup, built: false, scopePaths: ["a.tsx"], endpoints: [], notes: [],
    }) as unknown as PlanScreenFacts
    const plan = planBuild({ projectKind: "new", brand: { present: true, approved: true }, uxEverApproved: true, base: null, screens: [facts("a", "approved", "unapproved"), facts("b", "unapproved", "approved")], designCommitted: "yes", create: false, withServer: true })
    expect(plan.view.warnings).toEqual([expect.stringMatching(/^screen:web\/b is approved as a mockup/), expect.stringMatching(/^screen:web\/a has a mockup that is not approved/)])
  })
})

describe("is .gora/design committed (what a task starts from)", () => {
  it("commits only the generated files, and what codegen writes does not count as an uncommitted design", async () => {
    const repo = mkdtempSync(join(tmpdir(), "cg-commit-"))
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).toString()
    git("init", "-q")
    mkdirSync(join(repo, ".gora/design/codegen"), { recursive: true })
    mkdirSync(join(repo, "src"))
    writeFileSync(join(repo, ".gora/design/brand.json"), "{}")
    writeFileSync(join(repo, ".gitignore"), "ignored.png\n")
    git("add", "-A")
    git("commit", "-qm", "design")
    writeFileSync(join(repo, "src/view.tsx"), "x")
    writeFileSync(join(repo, "src/owner.txt"), "mine")
    writeFileSync(join(repo, "ignored.png"), "p")
    writeFileSync(join(repo, ".gora/design/codegen/manifest.json"), "{}")
    expect(await gitCommitState(repo, 1)).toBe("yes")
    const held = await commitGenerated(repo, ["src/view.tsx", "ignored.png", ".gora/design/codegen/manifest.json"])
    expect([...held!].sort()).toEqual([".gora/design/codegen/manifest.json", "src/view.tsx"])
    expect(git("status", "--porcelain")).toBe("?? src/owner.txt\n")
    expect(await commitGenerated(mkdtempSync(join(tmpdir(), "cg-plain-")), ["a"])).toBeNull()
  })

  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" })

  it("says no for untracked or modified files, yes once committed, unknown outside a repository", async () => {
    const repo = mkdtempSync(join(tmpdir(), "design-git-"))
    const plain = mkdtempSync(join(tmpdir(), "design-nogit-"))
    try {
      expect(await gitCommitState(plain, 0)).toBe("unknown")
      git(repo, "init", "-q")
      writeFileSync(join(repo, "readme.md"), "x")
      git(repo, "add", "-A")
      git(repo, "commit", "-q", "-m", "init")
      await seed(repo, { a: screenFile("a", "/a") })
      expect(await gitCommitState(repo, 3)).toBe("no") // untracked
      git(repo, "add", "-A")
      expect(await gitCommitState(repo, 3)).toBe("no") // staged, not committed
      git(repo, "commit", "-q", "-m", "design")
      expect(await gitCommitState(repo, 3)).toBe("yes")
      await writeDesignFile(repo, "screens/web/a.json", canon("screen", screenFile("a", "/a", [], { purpose: "edited" })))
      expect(await gitCommitState(repo, 3)).toBe("no") // modified
    } finally {
      rmSync(repo, { recursive: true, force: true })
      rmSync(plain, { recursive: true, force: true })
    }
  })

  it("a design written but never committed is «no» even when git status shows nothing for a folder it does not track", async () => {
    const repo = mkdtempSync(join(tmpdir(), "design-git2-"))
    try {
      git(repo, "init", "-q")
      writeFileSync(join(repo, ".gitignore"), ".gora/\n")
      git(repo, "add", "-A")
      git(repo, "commit", "-q", "-m", "init")
      await seed(repo, { a: screenFile("a", "/a") })
      // ignored by the project's own .gitignore: git status is silent, but no branch holds the files
      expect(await gitCommitState(repo, 3)).toBe("no")
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
})
