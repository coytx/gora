/**
 * The task plan of «Собрать недостающее» (plan_build), pure: given the facts about the approved design, the code and the server plan
 * (gathered by build.ts), decide which tasks exist, in which order, with which scope and which prerequisites. Nothing here reads a file,
 * the database or the clock; the same facts always give the same plan and the same idempotency keys.
 *
 * Order: first one task for the brand tokens and the base components (when the code lacks them), then the screens grouped by route
 * section. Each screen task waits for the base task and for the server tasks that build the requests the screen binds to; a screen whose
 * requests are already in the code waits for nothing but the base.
 */
import { sha256Hex, type DesignScreen } from "../../../../shared/design"
import { PIPELINE_LIMITS, type BuildPlanView, type PlannedBuildTask, type SkipCode } from "../../../../shared/design-pipeline"
import type { ScreenApproval } from "./approved"
import { baseBrief, screenBrief, type TaskText } from "./briefs"

export const BUILD_KEY_PREFIX = "design-build:"

/** Where a request a screen binds to stands, from the screen's point of view. */
export type EndpointState =
  | { state: "in-code" }
  /** The structure plan holds the card, approved, with no code yet: a server task builds it (it exists, or plan_build can make it). */
  | { state: "server-task"; key: string; part: string | null; taskId?: string; title?: string }
  /** A card exists but the owner has not approved the server plan for it. */
  | { state: "card-not-approved" }
  /** No card in the plan, nothing in the code. */
  | { state: "missing" }
  /** The server structure is not known (switch off, nothing extracted): nothing can be said, nothing blocks. */
  | { state: "unchecked" }

export interface PlanEndpoint { ref: string; how: "read" | "action"; stands: EndpointState }

export interface PlanScreenFacts {
  screen: DesignScreen
  approval: ScreenApproval
  /** The scan found the screen's code. */
  built: boolean
  /** Files the task may change. */
  scopePaths: string[]
  endpoints: PlanEndpoint[]
  /** The owner's notes on the card (data for the brief). */
  notes: string[]
  /** The generated view of the screen's frames (canvas codegen): its hash is part of the task key, its text goes into the brief. */
  codegen?: { hash: string; text: string; viewPath: string; containerPath: string }
  /** The canvas mockup of the screen, approved frame by frame apart from the screen itself; absent when it has none. */
  mockup?: "approved" | "partial" | "unapproved"
  /** A task already made under this screen's key: it is listed as it is and never counts against the per-call cap. */
  existingTaskId?: string
}

export interface PlanBaseFacts {
  /** The code lacks the brand tokens (no CSS variable of the brand's matches). */
  tokensMissing: boolean
  /** Components with no code found. */
  componentsMissing: string[]
  scopePaths: string[]
  /** Hash of the brand stage content: a changed brand makes a new base task. */
  brandHash: string
  /** What the brief shows the agent as data. */
  brandText: string
  componentsText: string
  stacks: string[]
  existingTaskId?: string
}

export interface PlanInput {
  projectKind: "new" | "existing"
  brand: { present: boolean; approved: boolean }
  /** The owner has approved the ux stage at least once. */
  uxEverApproved: boolean
  base: PlanBaseFacts | null
  screens: PlanScreenFacts[]
  /** Only these screens (keys); default all. */
  only?: readonly string[]
  /** `.gora/design` has changes no branch holds: a task would not find the screens. "unknown": git could not say. */
  designCommitted: "yes" | "no" | "unknown"
  create: boolean
  withServer: boolean
  maxScreens?: number
}

export interface PlannedServer { key: string; part: string | null; taskId?: string; title?: string }

export interface BuildPlan {
  view: Omit<BuildPlanView, "dryRun">
  /** What creation needs: the base task and the server tasks, then each screen task with the keys it waits for. Texts are the brief of each. */
  base: (PlannedBuildTask & TaskText) | null
  screens: (PlannedBuildTask & TaskText & { screenKey: string })[]
  server: PlannedServer[]
}

const shortHash = (text: string): string => sha256Hex(text).slice(0, 10)
export const baseTaskKey = (brandHash: string): string => `${BUILD_KEY_PREFIX}base:${brandHash.slice(0, 10)}`
export const screenTaskKey = (screenKey: string, fileHash: string): string => {
  const slug = screenKey.replace(/^screen:/, "").replace(/[^a-z0-9.]+/gi, "-").slice(0, 120)
  return `${BUILD_KEY_PREFIX}screen:${slug}:${fileHash.slice(0, 10)}`
}
/** The idempotency key of a screen's build task: the screen's key and what the screen says now, so an edited screen is a new task and the same screen twice is one. */
export const screenKeyOf = (screen: DesignScreen, codegenHash?: string): string => screenTaskKey(screen.key, shortHash(JSON.stringify(screen) + (codegenHash ?? "")))

/** The route section a screen is grouped in: the first fixed segment of its route (`/orders/:id` is `orders`, `/` is `root`). */
export function sectionOfRoute(route: string): string {
  const seg = route.split("/").filter((s) => s && !s.startsWith(":") && !s.startsWith("[") && !s.startsWith("{"))[0]
  return seg ? seg.toLowerCase() : "root"
}

const SKIP_TEXT: Record<SkipCode, string> = {
  "not-approved": "the owner has not approved this screen yet (the ux stage is approved in the Схема tab)", // i18n-ignore: model-facing
  "changed-after-approval": "the screen was changed after the owner approved it: it needs a new approval", // i18n-ignore: model-facing
  "already-built": "the code already has this screen", // i18n-ignore: model-facing
  "request-missing": "it binds a request that is neither in the code nor in the server plan", // i18n-ignore: model-facing
  "request-not-approved": "it binds a request whose server card the owner has not approved yet", // i18n-ignore: model-facing
  "server-task-missing": "the server task for its requests does not exist and withServer is off", // i18n-ignore: model-facing
}

export function planBuild(input: PlanInput): BuildPlan {
  const warnings: string[] = []
  const skipped: BuildPlanView["skipped"] = []
  const empty = (blocked: BuildPlanView["blocked"]): BuildPlan => ({
    view: { ok: true, blocked, warnings, tasks: [], skipped, deferred: 0, counts: { base: 0, screens: 0, server: 0, skipped: skipped.length } },
    base: null, screens: [], server: [],
  })
  if (input.screens.length === 0) {
    return empty({ code: "nothing-designed", message: "There are no screens in the design yet: describe them with set_screen first." }) // i18n-ignore: model-facing
  }
  // two approvals: an approved mockup alone makes no task, which has to be said before anything stops the plan
  for (const f of input.screens) {
    if (input.only?.length && !input.only.includes(f.screen.key)) continue
    if (f.built || f.existingTaskId || f.approval === "approved" || !f.mockup || f.mockup === "unapproved") continue
    warnings.push(`${f.screen.key} is approved as a mockup but not as a screen: no task is made until the owner approves the screen (the screens map of the Mockups tab).`) // i18n-ignore: model-facing
  }
  if (!input.brand.approved) {
    const msg = "The brand is not approved: the owner approves it in the Схема tab (Brand) before any screen is built." // i18n-ignore: model-facing
    if (input.projectKind === "new") return empty({ code: "brand-not-approved", message: msg })
    warnings.push(`${msg} This is an existing project, so the plan goes on.`) // i18n-ignore: model-facing
  }
  if (!input.uxEverApproved) {
    return empty({ code: "ux-not-approved", message: "The owner has not approved the screens: they approve the UX schema in the Схема tab, then tasks can be made from it." }) // i18n-ignore: model-facing
  }
  if (input.designCommitted === "no") {
    const message = "The .gora/design files have changes that no commit holds, so a task in its own working copy would not find the screens. Commit them first (git add .gora/design && git commit), then plan again." // i18n-ignore: model-facing
    // a dry run still shows the plan; only creating is refused
    if (input.create) return empty({ code: "design-uncommitted", message })
    warnings.push(message)
  } else if (input.designCommitted === "unknown") {
    warnings.push("Could not tell whether .gora/design is committed; tasks only see screens that are in the branch they start from.") // i18n-ignore: model-facing
  }

  const only = input.only?.length ? new Set(input.only) : null
  const candidates: PlanScreenFacts[] = []
  for (const f of input.screens) {
    if (only && !only.has(f.screen.key)) continue
    const skip = (code: SkipCode) => skipped.push({ screen: f.screen.key, code, reason: SKIP_TEXT[code] })
    if (f.approval === "changed") { skip("changed-after-approval"); continue }
    if (f.approval === "unapproved") { skip("not-approved"); continue }
    if (f.built) { skip("already-built"); continue }
    if (f.endpoints.some((e) => e.stands.state === "missing")) { skip("request-missing"); continue }
    if (f.endpoints.some((e) => e.stands.state === "card-not-approved")) { skip("request-not-approved"); continue }
    if (!input.withServer && f.endpoints.some((e) => e.stands.state === "server-task" && !e.stands.taskId)) { skip("server-task-missing"); continue }
    candidates.push(f)
  }
  if (only) for (const key of only) if (!input.screens.some((f) => f.screen.key === key)) skipped.push({ screen: key, code: "not-approved", reason: "no such screen in the design" }) // i18n-ignore: model-facing
  if (candidates.some((f) => f.endpoints.some((e) => e.stands.state === "unchecked"))) warnings.push("The server structure is not available, so the requests the screens bind to were not checked and no screen waits for a server task.") // i18n-ignore: model-facing

  // the base task: tokens and base components, once, before every screen
  let base: BuildPlan["base"] = null
  if (input.base && (input.base.tokensMissing || input.base.componentsMissing.length > 0) && (candidates.length > 0 || input.base.existingTaskId)) {
    const text = baseBrief(input.base)
    base = {
      kind: "base", key: baseTaskKey(input.base.brandHash), scopePaths: input.base.scopePaths, dependsOn: [],
      ...(input.base.existingTaskId ? { taskId: input.base.existingTaskId, created: false } : {}), ...text,
    }
  }

  // screens by route section, then by route
  const ordered = [...candidates].sort((a, b) => {
    const sa = sectionOfRoute(a.screen.route), sb = sectionOfRoute(b.screen.route)
    if (sa !== sb) return sa === "root" ? -1 : sb === "root" ? 1 : sa < sb ? -1 : 1
    return a.screen.route < b.screen.route ? -1 : a.screen.route > b.screen.route ? 1 : a.screen.key < b.screen.key ? -1 : 1
  })
  // a screen that already has its task is listed as it is and costs nothing; the cap counts only the tasks this call would make
  const cap = input.maxScreens ?? PIPELINE_LIMITS.buildTasks
  const fresh = ordered.filter((f) => !f.existingTaskId)
  const allowed = new Set([...ordered.filter((f) => f.existingTaskId), ...fresh.slice(0, cap)])
  const take = ordered.filter((f) => allowed.has(f))
  for (const f of take) {
    if (f.existingTaskId) continue
    if (f.mockup === "unapproved") warnings.push(`${f.screen.key} has a mockup that is not approved: the screen is built without it.`) // i18n-ignore: model-facing
    else if (f.mockup === "partial") warnings.push(`${f.screen.key} has a mockup only partly approved: the frames that are not approved are not used.`) // i18n-ignore: model-facing
  }
  const server = new Map<string, PlannedServer>()
  const screens: BuildPlan["screens"] = take.map((f) => {
    const section = sectionOfRoute(f.screen.route)
    const waits = new Set<string>()
    if (base) waits.add(base.key)
    for (const e of f.endpoints) {
      if (e.stands.state !== "server-task") continue
      waits.add(e.stands.key)
      if (!server.has(e.stands.key)) server.set(e.stands.key, { key: e.stands.key, part: e.stands.part, ...(e.stands.taskId ? { taskId: e.stands.taskId } : {}), ...(e.stands.title ? { title: e.stands.title } : {}) })
    }
    if (f.scopePaths.length === 0) warnings.push(`${f.screen.key} has no source file: set source.file with set_screen so its task has a scope.`) // i18n-ignore: model-facing
    const text = screenBrief({ screen: f.screen, codegen: f.codegen, section, notes: f.notes, hasBase: !!base, stacks: input.base?.stacks ?? [], waitsFor: [...waits].filter((k) => k !== base?.key) })
    return {
      kind: "screen" as const, key: screenKeyOf(f.screen, f.codegen?.hash), screen: f.screen.key, screenKey: f.screen.key, section,
      scopePaths: f.scopePaths, dependsOn: [...waits], ...(f.existingTaskId ? { taskId: f.existingTaskId, created: false } : {}), ...text,
    }
  })

  const tasks: PlannedBuildTask[] = [
    ...[...server.values()].map((s) => ({ kind: "server" as const, key: s.key, title: s.title ?? `Build: ${s.part ?? "other"}`, scopePaths: [], dependsOn: [], ...(s.taskId ? { taskId: s.taskId, created: false } : {}) })), // i18n-ignore: model-facing
    ...(base ? [stripText(base)] : []),
    ...screens.map(stripText),
  ]
  return {
    view: {
      ok: true, warnings: [...new Set(warnings)], tasks, skipped, deferred: fresh.length - Math.min(cap, fresh.length),
      counts: { base: base ? 1 : 0, screens: screens.length, server: server.size, skipped: skipped.length },
    },
    base, screens, server: [...server.values()],
  }
}

const stripText = <T extends PlannedBuildTask & Partial<TaskText>>(t: T): PlannedBuildTask => ({
  kind: t.kind, key: t.key, title: t.title, ...(t.screen ? { screen: t.screen } : {}), ...(t.section ? { section: t.section } : {}),
  scopePaths: t.scopePaths, dependsOn: t.dependsOn, ...(t.taskId ? { taskId: t.taskId } : {}), ...(t.created !== undefined ? { created: t.created } : {}),
})

