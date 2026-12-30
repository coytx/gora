/**
 * «Собрать недостающее» for the interface (plan_build / design.buildMissing): gathers the facts the planner (plan.ts) needs, and, when asked,
 * creates the tasks through the project orchestrator, the same path the server plan's own «Поручить агенту построить недостающее»
 * takes (`createProjectTask`, idempotent per key). The server tasks a screen waits for are the structure plan's own: their specs and
 * idempotency keys come from `buildTaskSpec` (structure/plan-build.ts), so pressing the server layer's own button later creates nothing twice.
 */
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { DesignModel } from "../../../../shared/design"
import type { BuildPlanView } from "../../../../shared/design-pipeline"
import { emptyDesignScan, type DesignScan } from "../../../../shared/design-scan"
import type { StructureView } from "../../../../shared/structure"
import type { KvSqlite } from "../../db/kv"
import { resolveEndpointRef } from "../../structure/merge-logic"
import { buildTaskSpec, planBuildGroups, type BuildDeps as StructureBuildDeps, type BuildTaskSpec } from "../../structure/plan-build"
import { buildStructureView } from "../../structure/view"
import { stageStates } from "../approval"
import { loadApprovals } from "../profile-store"
import { ensureScan, type ScanRoots, type ScanServiceDeps } from "../scan/service"
import type { LoadedDesign } from "../store"
import { screenApprovals } from "./approved"
import { baseTaskKey, planBuild, screenKeyOf, type BuildPlan, type EndpointState, type PlanBaseFacts, type PlanEndpoint, type PlanScreenFacts } from "./plan"
import { codegenFactsFor, type CodegenRun } from "../codegen/facts"
import { screensFoundInCode } from "./status"
import type { ImpactTaskEntry } from "./impact"
import { loadDesignTasks, loadPipelineState, notesOf, registerDesignTask } from "./state"

const execFileAsync = promisify(execFile)

/** One task of the plan as the orchestrator creates it. */
export interface DesignTaskSpec {
  idempotencyKey: string
  title: string
  objective: string
  context: string
  constraints: string[]
  successCriteria: string[]
  scopePaths: string[]
  /** Ids of the tasks it waits for. */
  dependsOn: string[]
}
export interface MadeTask { taskId: string; taskChatId: string; created: boolean; status: string }
export interface ExistingTask { id: string; taskChatId: string; title: string; status: string }

export interface BuildDeps {
  now?: () => number
  sqlite?: KvSqlite
  scan?: ScanServiceDeps
  /** The code scan the plan reads (what is built already). Default: `ensureScan` of the working copy (a fresh scan when files changed). */
  scanner?: (roots: ScanRoots, loaded: LoadedDesign) => Promise<DesignScan>
  /** The structure view of the project; null when there is none. Default: `buildStructureView`. */
  view?: (projectId: string) => StructureView | null
  /** The project's main chat, read only (null when it does not exist yet). */
  orchestratorChat?: (projectId: string) => string | null
  /** The task a chat already has under an idempotency key. Default: the project orchestrator's repository. */
  taskByKey?: (chatId: string, key: string) => ExistingTask | null
  /** Create one design task (the project's main chat is made if needed). Default: `createProjectTask` with the engine the project's settings choose. */
  createTask?: (spec: DesignTaskSpec) => Promise<MadeTask>
  /** The server plan's own task creation (the structure plan's `BuildDeps`). Default: `defaultBuildDeps`. */
  server?: StructureBuildDeps
  /** Whether `.gora/design` is committed in the project's main copy (tasks start from the committed branch). */
  commitState?: (projectPath: string, files: number) => Promise<"yes" | "no" | "unknown">
  /** Commit the generated files. Default: `commitGenerated`. */
  commitFiles?: (projectPath: string, paths: readonly string[]) => Promise<Set<string> | null>
}

const normPath = (p: string): string => p.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "")
const slugOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "")

// ---- default seams (loaded on demand: the planner and the tool stay importable without the task database) ----
export async function defaultCreateTask(projectId: string, spec: DesignTaskSpec): Promise<MadeTask> {
  const { createProjectTask, ensureProjectChat } = await import("../../project-orchestrator/repository")
  const { engineFor } = await import("../../structure/plan-build-default")
  const { chat } = ensureProjectChat(projectId)
  const engine = await engineFor(chat.id)
  const result = await createProjectTask({
    orchestratorChatId: chat.id, title: spec.title,
    brief: { objective: spec.objective, context: spec.context, inputFiles: [], constraints: spec.constraints, successCriteria: spec.successCriteria },
    scopePaths: spec.scopePaths, dependsOn: spec.dependsOn, provider: engine.provider, model: engine.model, effort: null, mode: "agent", useWorktree: true,
    idempotencyKey: spec.idempotencyKey,
  })
  const { projectTaskRunner } = await import("../../project-orchestrator/runner")
  if (result.created) projectTaskRunner.enqueue(result.task.id)
  return { taskId: result.task.id, taskChatId: result.task.taskChatId, created: result.created, status: result.task.status }
}

async function defaultTaskByKey(chatId: string, key: string): Promise<ExistingTask | null> {
  const { getTaskByIdempotencyKey } = await import("../../project-orchestrator/repository")
  const t = getTaskByIdempotencyKey(chatId, key)
  return t ? { id: t.id, taskChatId: t.taskChatId, title: t.title, status: t.status } : null
}

async function defaultOrchestratorChat(projectId: string): Promise<string | null> {
  const { findActiveProjectChat } = await import("../../project-orchestrator/repository")
  return findActiveProjectChat(projectId)?.id ?? null
}

/** Is `.gora/design` as the planner sees it in the branch a task starts from: no change git does not hold, and at least one tracked file. */
export async function gitCommitState(projectPath: string, files: number): Promise<"yes" | "no" | "unknown"> {
  try {
    const run = (args: string[]) => execFileAsync("git", ["-C", projectPath, ...args], { timeout: 10_000, maxBuffer: 1 << 20 }).then((r) => r.stdout)
    // codegen/ is what plan_build itself writes and commits (and the acceptance report): no screen or frame lives there
    const dirty = (await run(["status", "--porcelain", "--untracked-files=all", "--", ".gora/design", ":(exclude).gora/design/codegen"])).trim()
    if (dirty) return "no"
    if (files > 0 && !(await run(["ls-files", "--", ".gora/design"])).trim()) return "no"
    return "yes"
  } catch {
    return "unknown"
  }
}

/**
 * Commits the generated files, and nothing else, so that a task's worktree has them. Returns which of `paths` git now holds; null when the
 * folder is not a repository (tasks then work in the folder itself).
 */
export async function commitGenerated(projectPath: string, paths: readonly string[]): Promise<Set<string> | null> {
  const run = (args: string[]) => execFileAsync("git", ["-C", projectPath, "--literal-pathspecs", ...args], { timeout: 60_000, maxBuffer: 1 << 22 }).then((r) => r.stdout)
  const list = async (args: string[]) => (await run(args)).split("\0").filter(Boolean)
  try { await run(["rev-parse", "--is-inside-work-tree"]) } catch { return null }
  if (paths.length === 0) return new Set()
  // ignored files are left out on purpose: the caller sees they are not held
  const fresh = await list(["ls-files", "-z", "--others", "--exclude-standard", "--", ...paths])
  if (fresh.length) await run(["add", "--", ...fresh])
  const changed = await list(["diff", "HEAD", "--name-only", "--relative", "--no-renames", "-z", "--", ...paths])
  if (changed.length) {
    const { identityArgs } = await import("../../project-orchestrator/git")
    await run([...(await identityArgs(projectPath)), "commit", "-m", "design: code generated from the approved mockups", "--", ...changed]) // i18n-ignore: commit message, stored in the repository
  }
  return new Set(await list(["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ...paths]))
}

// ---- the server plan's tasks (structure/plan-build.ts) ----
export interface ServerGroupRef { key: string; part: string | null; spec: BuildTaskSpec }

/** Each missing endpoint card (approved, no code) with the task key of the structure plan's group that builds it. */
export function serverGroupsOf(view: Pick<StructureView, "items" | "plan"> & { resources?: StructureView["resources"] }): Map<string, ServerGroupRef> {
  const out = new Map<string, ServerGroupRef>()
  const rev = view.plan.approvedRev ?? view.plan.rev
  const { groups, members } = planBuildGroups(view)
  for (const group of groups) {
    const items = members.get(group.id) ?? []
    const spec = buildTaskSpec(group, items, rev, "The work starts from the project's main checkout.", `Build: ${group.label ?? "other"}`) // i18n-ignore: model-facing
    for (const item of items) if (item.kind === "endpoint") out.set(item.key, { key: spec.idempotencyKey, part: group.label, spec })
  }
  return out
}

// ---- facts ----
const scopeOf = (screen: DesignModel["screens"][number]): string[] => {
  const file = screen.source?.file ? normPath(screen.source.file) : ""
  if (!file) return []
  // a Next page is a folder: its loading, error and template files sit beside it
  return /(^|\/)page\.(?:[tj]sx?|mdx?)$/.test(file) && file.includes("/") ? [file, file.slice(0, file.lastIndexOf("/"))] : [file]
}

function endpointsOf(screen: DesignModel["screens"][number], view: StructureView | null, groups: Map<string, ServerGroupRef>, taskOf: (key: string) => ExistingTask | null): PlanEndpoint[] {
  const out: PlanEndpoint[] = []
  const seen = new Set<string>()
  const refs = [
    ...screen.data.map((d) => ({ ref: d.reads, how: "read" as const })),
    ...screen.actions.filter((a) => a.calls).map((a) => ({ ref: a.calls!, how: "action" as const })),
  ]
  for (const { ref, how } of refs) {
    if (seen.has(ref)) continue
    seen.add(ref)
    out.push({ ref, how, stands: standsOf(ref, view, groups, taskOf) })
  }
  return out
}

function standsOf(ref: string, view: StructureView | null, groups: Map<string, ServerGroupRef>, taskOf: (key: string) => ExistingTask | null): EndpointState {
  if (!view || !view.enabled || (!view.plan.exists && !view.code.hasSnapshot)) return { state: "unchecked" }
  let key: string | null = null
  try {
    key = resolveEndpointRef(view, ref)
  } catch { /* unknown */ }
  const item = key ? view.items.find((i) => i.key === key) : undefined
  if (!item) return { state: "missing" }
  if (item.inCode) return { state: "in-code" }
  if (!item.planned) return { state: "in-code" }
  if (item.planState !== "approved") return { state: "card-not-approved" }
  const group = groups.get(item.key)
  // approved, no code, but not a draft (an agent holds it): somebody is building it already; nothing to order behind
  if (!group) return { state: "in-code" }
  const task = taskOf(group.key)
  return { state: "server-task", key: group.key, part: group.part, ...(task ? { taskId: task.id, title: task.title } : {}) }
}

/** Components with no code found: no `source.file` and no scanned component of the same name. */
function missingComponents(loaded: LoadedDesign, scan: DesignScan): string[] {
  const names = new Set(scan.components.map((c) => slugOf(c.name)))
  return loaded.components.filter((c) => !c.source?.file && !names.has(slugOf(c.key.replace(/^component:/, "")))).map((c) => c.key)
}

const clip = (v: unknown, n: number): string => {
  const text = JSON.stringify(v)
  return text.length > n ? `${text.slice(0, n - 1)}…` : text
}

function baseFacts(loaded: LoadedDesign, scan: DesignScan, brandHash: string): PlanBaseFacts | null {
  const brand = loaded.brand
  if (!brand) return null
  const tokenKeys = brand.tokens.length
  // the brand's tokens count as present when the scan found any CSS variable or config entry of the project at all
  const tokensMissing = tokenKeys > 0 && scan.tokens.length === 0
  const componentsMissing = missingComponents(loaded, scan)
  const scope = [...new Set([...scan.tokens.map((t) => normPath(t.source.file)), ...loaded.components.filter((c) => componentsMissing.includes(c.key) && c.source?.file).map((c) => normPath(c.source!.file))])].slice(0, 20)
  return {
    tokensMissing, componentsMissing, scopePaths: scope, brandHash, stacks: scan.stacks,
    brandText: clip({
      essence: brand.essence, tone: brand.tone, prohibitions: brand.prohibitions, ...(brand.summary ? { summary: brand.summary } : {}),
      tokens: brand.tokens.map((t) => ({ key: t.key, type: t.type, ...(t.role ? { role: t.role } : {}), ...(t.value ? { value: t.value } : {}), ...(t.themes ? { themes: t.themes } : {}), ...(t.alias ? { alias: t.alias } : {}) })),
      typeScale: brand.typeScale, spacing: brand.spacing, radii: brand.radii, rules: brand.rules.map((r) => r.text),
    }, 6_000),
    componentsText: clip(loaded.components.filter((c) => componentsMissing.includes(c.key) || tokensMissing).map((c) => ({
      key: c.key, purpose: c.purpose, uses: c.uses, variants: c.variants, states: c.states.map((s) => ({ id: s.id, ...(s.note ? { note: s.note } : {}) })), ...(c.source ? { source: c.source.file } : {}),
    })), 6_000),
  }
}

export interface RunBuildInput {
  projectId: string
  /** The working copy the design is read from, and the project's main copy (where tasks start from). */
  root: string
  projectPath: string
  loaded: LoadedDesign
  /** false = a dry run: the plan, nothing created. */
  create: boolean
  withServer?: boolean
  only?: readonly string[]
}

/** The plan (and, with `create`, the tasks). Never throws for a plan that cannot be made: that is `blocked`. */
export async function runPlanBuild(input: RunBuildInput, deps: BuildDeps = {}): Promise<BuildPlanView> {
  const now = (deps.now ?? Date.now)()
  const { loaded, projectId } = input
  const roots: ScanRoots = { projectId, root: input.root, projectPath: input.projectPath }
  const scanWarnings: string[] = []
  let scan: DesignScan = emptyDesignScan()
  try {
    scan = deps.scanner ? await deps.scanner(roots, loaded) : (await ensureScan(roots, loaded, { sqlite: deps.sqlite, now: () => now, ...deps.scan })).scan
  } catch (error) {
    scanWarnings.push(`The code could not be scanned (${error instanceof Error ? error.message.slice(0, 120) : "unknown error"}): no screen is treated as already built.`) // i18n-ignore: model-facing
  }
  const model: DesignModel = { manifest: loaded.manifest, brand: loaded.brand, components: loaded.components, screens: loaded.screens, journeys: loaded.journeys }
  const approvals = loadApprovals(projectId, deps.sqlite)
  const stages = stageStates(loaded, approvals)
  const found = screensFoundInCode(model, scan)
  const kind: "new" | "existing" = loaded.manifest?.project ?? (scan.routes.length + scan.tokens.length + scan.components.length > 0 ? "existing" : "new")

  let view: StructureView | null = null
  try {
    view = (deps.view ?? ((id: string) => buildStructureView(id, now, { sqlite: deps.sqlite })))(projectId)
  } catch { view = null }
  const groups = view ? serverGroupsOf(view) : new Map<string, ServerGroupRef>()
  const chat = (deps.orchestratorChat ? deps.orchestratorChat(projectId) : await defaultOrchestratorChat(projectId).catch(() => null))
  const existing = new Map<string, ExistingTask | null>()
  const lookups: Promise<void>[] = []
  const taskByKey = (key: string): ExistingTask | null => existing.get(key) ?? null
  const want = async (key: string) => {
    if (!chat || existing.has(key)) return
    try {
      existing.set(key, deps.taskByKey ? deps.taskByKey(chat, key) : await defaultTaskByKey(chat, key))
    } catch { existing.set(key, null) }
  }
  // the tasks that already exist under the keys the plan would use: the server tasks, the base task and each screen's task
  for (const g of new Set([...groups.values()].map((g) => g.key))) lookups.push(want(g))
  lookups.push(want(baseTaskKey(stages.brand.hash)))
  // the code the approved frames generate (canvas): its hash is part of each screen task's key
  // read from the main copy, like the files the tasks will start from
  const routes = new Map(loaded.screens.map((s) => [s.key, s.route]))
  const routeOf = (key: string): string | null => routes.get(key) ?? null
  const none: CodegenRun = { facts: new Map(), written: [], conflicts: [], warnings: [], mockups: new Map() }
  const cg = await codegenFactsFor(input.projectPath, loaded.screens.map((s) => s.key), { write: false, routeOf }).catch(() => none)
  for (const screen of loaded.screens) lookups.push(want(screenKeyOf(screen, cg.facts.get(screen.key)?.hash)))
  await Promise.all(lookups)

  const approvalOf = screenApprovals(loaded, approvals)
  const pipeline = loadPipelineState(projectId, deps.sqlite)
  const screenFacts = (): PlanScreenFacts[] => loaded.screens.map((screen) => ({
    ...(cg.mockups.get(screen.key) ? { mockup: cg.mockups.get(screen.key)! } : {}),
    screen, approval: approvalOf.get(screen.key) ?? "unapproved", built: found.has(screen.key), scopePaths: scopeOf(screen),
    endpoints: endpointsOf(screen, view, groups, taskByKey), ...(cg.facts.get(screen.key) ? { codegen: cg.facts.get(screen.key)! } : {}), ...(taskByKey(screenKeyOf(screen, cg.facts.get(screen.key)?.hash)) ? { existingTaskId: taskByKey(screenKeyOf(screen, cg.facts.get(screen.key)?.hash))!.id } : {}),
    notes: notesOf(pipeline, screen.key).filter((n) => n.kind !== "accepted").map((n) => n.text),
  }))
  const baseKey = baseTaskKey(stages.brand.hash)
  const base = baseFacts(loaded, scan, stages.brand.hash)
  if (base) base.existingTaskId = taskByKey(baseKey)?.id
  const designCommitted = await (deps.commitState ?? gitCommitState)(input.projectPath, loaded.files.length)

  const makePlan = () => planBuild({
    projectKind: kind,
    brand: { present: !!loaded.brand, approved: stages.brand.status === "approved" && stages.brand.files > 0 },
    uxEverApproved: !!approvals.ux,
    base, screens: screenFacts(), only: input.only, designCommitted, create: input.create, withServer: input.withServer !== false,
  })
  let plan = makePlan()
  const notes: string[] = []
  if (!plan.view.blocked && plan.screens.some((t) => !t.taskId && cg.facts.has(t.screenKey))) {
    if (!input.create) notes.push("Creating the tasks writes the code of the approved mockups into the project and commits those files.") // i18n-ignore: model-facing
    else {
      // the tasks start from the main copy's branch: the generated files are written there and committed before any task exists
      try {
        const wrote = await codegenFactsFor(input.projectPath, plan.screens.map((t) => t.screenKey), { write: true, routeOf })
        const held = await (deps.commitFiles ?? commitGenerated)(input.projectPath, wrote.written)
        if (held) {
          const lost = [...wrote.written.filter((p) => p.startsWith("src/")), ...[...wrote.facts.values()].map((f) => f.viewPath)].find((p) => !held.has(p))
          if (lost) throw new Error(`git does not hold ${lost}`)
          // a brief must not point at a picture the task cannot open
          for (const f of wrote.facts.values()) for (const v of f.views) if (v.pngPath && !held.has(v.pngPath)) f.text = f.text.replace(`, picture ${v.pngPath}`, "")
        }
        for (const [key, f] of wrote.facts) cg.facts.set(key, f)
        plan = makePlan()
        if (held && wrote.written.length) notes.push(`Committed the code generated from the approved mockups (${wrote.written.length} files).`) // i18n-ignore: model-facing
        for (const path of wrote.conflicts) notes.push(`${path} was changed by hand and was not generated again.`) // i18n-ignore: model-facing
      } catch (error) {
        const message = `The code generated from the mockups could not be committed, so no task was made: a task would not see it. Commit src, public and .gora/design/codegen, then plan again. (${error instanceof Error ? error.message.slice(0, 200) : "unknown error"})` // i18n-ignore: model-facing
        return { ...plan.view, dryRun: true, blocked: { code: "code-uncommitted", message }, tasks: [], counts: { base: 0, screens: 0, server: 0, skipped: plan.view.skipped.length }, warnings: [...scanWarnings, ...plan.view.warnings] }
      }
    }
  }
  plan.view.warnings = [...scanWarnings, ...plan.view.warnings, ...notes]

  if (!input.create || plan.view.blocked) return { ...plan.view, dryRun: true }
  return { ...plan.view, dryRun: false, ...(await createTasks(input, plan, groups, deps, chat)) }
}

/** Create the server tasks, the base task and the screen tasks in dependency order; one that cannot be made is reported and its dependents are not made. */
async function createTasks(input: RunBuildInput, plan: BuildPlan, groups: Map<string, ServerGroupRef>, deps: BuildDeps, chat: string | null): Promise<Partial<BuildPlanView>> {
  const { projectId } = input
  const ids = new Map<string, string>()
  const byKey = new Map(plan.view.tasks.map((t) => [t.key, t]))
  const failed = new Set<string>()
  const fail = (key: string, error: unknown) => {
    failed.add(key)
    const t = byKey.get(key)
    if (t) t.error = (error instanceof Error ? error.message : String(error)).slice(0, 200)
  }

  // server tasks of the structure plan: the same specs and keys its own button uses
  const specs = new Map([...groups.values()].map((g) => [g.key, g.spec]))
  for (const s of plan.server) {
    const t = byKey.get(s.key)
    if (s.taskId) { ids.set(s.key, s.taskId); continue }
    try {
      const spec = specs.get(s.key)
      if (!spec) throw new Error("the server card is no longer in the plan")
      const server = deps.server ?? (await import("../../structure/plan-build-default")).defaultBuildDeps(projectId)
      const made = await server.createTask(spec)
      if (made.created) server.start(made.taskId)
      ids.set(s.key, made.taskId)
      if (t) { t.taskId = made.taskId; t.created = made.created }
    } catch (error) { fail(s.key, error) }
  }

  const make = async (text: PlanTextLike, kind: "base" | "screen", screen?: string): Promise<void> => {
    const t = byKey.get(text.key)!
    if (t.taskId) { ids.set(text.key, t.taskId); await remember(t.taskId, text, kind, screen); return }
    const waits = text.dependsOn.map((k) => ({ k, id: ids.get(k) }))
    const lost = waits.find((w) => !w.id)
    if (lost) { fail(text.key, `waits for ${lost.k}, which could not be created`); return }
    try {
      const spec: DesignTaskSpec = {
        idempotencyKey: text.key, title: text.title, objective: text.objective, context: text.context, constraints: text.constraints,
        successCriteria: text.successCriteria, scopePaths: text.scopePaths, dependsOn: waits.map((w) => w.id!),
      }
      const made = await (deps.createTask ? deps.createTask(spec) : defaultCreateTask(projectId, spec))
      ids.set(text.key, made.taskId)
      t.taskId = made.taskId
      t.created = made.created
      registerDesignTask(projectId, {
        key: text.key, taskId: made.taskId, taskChatId: made.taskChatId, kind, ...(screen ? { screen } : {}), status: made.status, title: text.title.slice(0, 200), at: (deps.now ?? Date.now)(),
      }, deps.sqlite)
    } catch (error) { fail(text.key, error) }
  }
  const remember = async (taskId: string, text: PlanTextLike, kind: "base" | "screen", screen?: string) => {
    // a task found under its key is registered too (the registry is what «in progress» and the closing gate read)
    try {
      const have = chat && (deps.taskByKey ? deps.taskByKey(chat, text.key) : await defaultTaskByKey(chat, text.key))
      if (have) registerDesignTask(projectId, { key: text.key, taskId, taskChatId: have.taskChatId, kind, ...(screen ? { screen } : {}), status: have.status, title: text.title.slice(0, 200), at: (deps.now ?? Date.now)() }, deps.sqlite)
    } catch { /* the plan is still right without the registry entry */ }
  }

  if (plan.base) await make(plan.base, "base")
  for (const s of plan.screens) await make(s, "screen", s.screenKey)
  return {}
}

interface PlanTextLike { key: string; title: string; objective: string; context: string; constraints: string[]; successCriteria: string[]; scopePaths: string[]; dependsOn: string[] }

/**
 * The build tasks `impact` can name: the tasks plan_build made (a screen's, and the base task under the key `base`) and the server plan's
 * own tasks of the requests it still builds. Read only: it never makes the project's main chat.
 */
export async function impactTaskEntries(projectId: string, view: Pick<StructureView, "items" | "plan"> | null, deps: BuildDeps = {}): Promise<ImpactTaskEntry[]> {
  const out: ImpactTaskEntry[] = []
  const seen = new Set<string>()
  for (const t of loadDesignTasks(projectId, deps.sqlite)) {
    const key = t.kind === "base" ? "base" : t.screen
    if (key && !seen.has(`${key}:${t.taskId}`)) {
      seen.add(`${key}:${t.taskId}`)
      out.push({ key, taskId: t.taskId, title: t.title ?? key, status: t.status })
    }
  }
  try {
    const chat = deps.orchestratorChat ? deps.orchestratorChat(projectId) : await defaultOrchestratorChat(projectId)
    if (view && chat) {
      const byGroup = new Map<string, ExistingTask | null>()
      for (const [endpoint, group] of serverGroupsOf(view)) {
        if (!byGroup.has(group.key)) byGroup.set(group.key, deps.taskByKey ? deps.taskByKey(chat, group.key) : await defaultTaskByKey(chat, group.key))
        const task = byGroup.get(group.key)
        if (task) out.push({ key: endpoint, taskId: task.id, title: task.title, status: task.status })
      }
    }
  } catch { /* the design's own tasks are still listed */ }
  return out
}
