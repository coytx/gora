/**
 * The layout pipeline of the design layer («Вёрстка», stage 3), pure (zod and plain functions, no node, no electron):
 *   - the screen build status model: planned / in progress / built / drifted / accepted;
 *   - screenshots attached to screen states (references only: the picture is a managed asset) and their caps;
 *   - the owner's acceptance of a screen (screen file hash + shot ids) and the notes written to a screen card;
 *   - the shapes of the plan_build answer and of the impact answer;
 *   - the orchestrator's one-line context with «N не построены, M ждут приёмки».
 * The server half is src/main/lib/design/pipeline/ and src/main/lib/design/shots.ts; the prose contract is docs/design-contract.md (section 9.4).
 */
import { z } from "zod"
import { SCREEN_STATES, screenRefSchema, sha256Hex } from "./design"

// ---- limits ----
export const SHOT_VIEWPORTS = ["phone", "tablet", "desktop"] as const
export type ShotViewport = (typeof SHOT_VIEWPORTS)[number]
export const SHOT_THEMES = ["light", "dark"] as const
export type ShotTheme = (typeof SHOT_THEMES)[number]
export const SHOT_MIMES = ["image/png", "image/jpeg", "image/webp"] as const

export const PIPELINE_LIMITS = {
  /** One picture, in bytes (the preview tools produce PNG or JPEG well under it). */
  shotBytes: 8 * 1024 * 1024,
  /** References kept per screen: 5 states x 3 windows x 2 themes = 30, plus room for custom states. */
  shotsPerScreen: 36,
  /** References kept per project; the oldest go first. */
  shots: 1000,
  notesPerScreen: 30,
  notes: 1200,
  noteText: 1000,
  /** Screen tasks one plan_build call creates (the rest is `deferred`: call again). */
  buildTasks: 30,
  /** Hits listed per group of an impact answer. */
  impactListed: 200,
} as const

// ---- screenshots ----
const stateIdStr = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(48)
export const shotRefSchema = z.object({
  id: z.string().regex(/^shot-[a-z0-9]{6,32}$/),
  screen: screenRefSchema,
  state: stateIdStr,
  viewport: z.enum(SHOT_VIEWPORTS),
  theme: z.enum(SHOT_THEMES),
  /** The managed asset (`gora-asset://<assetId>`, served by the authenticated /assets/:id). */
  assetId: z.string().regex(/^[a-z0-9]{8,64}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(1).max(PIPELINE_LIMITS.shotBytes),
  mime: z.enum(SHOT_MIMES),
  at: z.number().int().nonnegative(),
  /** The chat that attached it. */
  by: z.string().min(1).max(120),
}).strict()
export type ShotRef = z.infer<typeof shotRefSchema>
export const shotsStateSchema = z.object({ shots: z.array(shotRefSchema).max(PIPELINE_LIMITS.shots) }).strict()

/** A screen state seen in one window and theme is one slot: a newer shot replaces the older. */
export const shotSlot = (s: Pick<ShotRef, "screen" | "state" | "viewport" | "theme">): string => `${s.screen}|${s.state}|${s.viewport}|${s.theme}`

export interface AddShotResult { shots: ShotRef[]; replaced: ShotRef | null; evicted: ShotRef[] }

/**
 * Add a reference. The same slot is replaced; past the per-screen cap the oldest of that screen go; past the project cap the oldest
 * of all go. Pure: the caller removes the pictures of `replaced` and `evicted`.
 */
export function addShot(current: readonly ShotRef[], shot: ShotRef, limits: { perScreen: number; total: number } = { perScreen: PIPELINE_LIMITS.shotsPerScreen, total: PIPELINE_LIMITS.shots }): AddShotResult {
  const slot = shotSlot(shot)
  const replaced = current.find((s) => shotSlot(s) === slot) ?? null
  let next = [...current.filter((s) => shotSlot(s) !== slot), shot]
  const evicted: ShotRef[] = []
  const oldestFirst = (a: ShotRef, b: ShotRef) => a.at - b.at || (a.id < b.id ? -1 : 1)
  const own = next.filter((s) => s.screen === shot.screen && s.id !== shot.id).sort(oldestFirst)
  for (const s of own.slice(0, Math.max(0, own.length + 1 - limits.perScreen))) evicted.push(s)
  next = next.filter((s) => !evicted.includes(s))
  const rest = next.filter((s) => s.id !== shot.id).sort(oldestFirst)
  for (const s of rest.slice(0, Math.max(0, next.length - limits.total))) evicted.push(s)
  next = next.filter((s) => !evicted.includes(s))
  return { shots: next, replaced, evicted }
}

/** The shots of one screen, newest first. */
export const shotsOfScreen = (shots: readonly ShotRef[], screen: string): ShotRef[] => shots.filter((s) => s.screen === screen).sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))

const VIEWPORT_ORDER: readonly ShotViewport[] = ["desktop", "tablet", "phone"]
/** The picture that stands for a screen on the map: the ready state first, the widest window, the light theme, the newest. */
export function thumbnailShot(shots: readonly ShotRef[], screen: string): ShotRef | null {
  const own = shotsOfScreen(shots, screen)
  const rank = (s: ShotRef) => [
    s.state === "ready" ? 0 : (SCREEN_STATES as readonly string[]).includes(s.state) ? 1 : 2,
    VIEWPORT_ORDER.indexOf(s.viewport),
    s.theme === "light" ? 0 : 1,
  ]
  return own.sort((a, b) => {
    const ra = rank(a), rb = rank(b)
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!
    return b.at - a.at
  })[0] ?? null
}

/** What the renderer loads for a reference: `gora-asset://<id>`. */
export const shotUrl = (s: Pick<ShotRef, "assetId">): string => `gora-asset://${s.assetId}`

/** The map thumbnails of all screens: screen key -> address the renderer can show. */
export function thumbnailMap(shots: readonly ShotRef[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const screen of new Set(shots.map((s) => s.screen))) {
    const pick = thumbnailShot(shots, screen)
    if (pick) out.set(screen, shotUrl(pick))
  }
  return out
}

// ---- acceptance and notes (profile store) ----
export const acceptanceSchema = z.object({
  screen: screenRefSchema,
  /** SHA-256 of the screen's design file as the owner saw it. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The shots the owner looked at, sorted. */
  shotIds: z.array(z.string().max(48)).max(PIPELINE_LIMITS.shotsPerScreen),
  at: z.number().int().positive(),
  comment: z.string().max(PIPELINE_LIMITS.noteText).optional(),
  /** The owner accepted without a single picture (explicit). */
  withoutShots: z.boolean().optional(),
}).strict()
export type ScreenAcceptance = z.infer<typeof acceptanceSchema>

export const NOTE_KINDS = ["comment", "accepted", "unaccepted"] as const
export type ScreenNoteKind = (typeof NOTE_KINDS)[number]
export const screenNoteSchema = z.object({
  id: z.string().regex(/^note-[a-z0-9]{6,32}$/),
  screen: screenRefSchema,
  text: z.string().trim().min(1).max(PIPELINE_LIMITS.noteText),
  kind: z.enum(NOTE_KINDS),
  at: z.number().int().nonnegative(),
}).strict()
export type ScreenNote = z.infer<typeof screenNoteSchema>
export const pipelineStateSchema = z.object({
  acceptances: z.array(acceptanceSchema).max(400),
  notes: z.array(screenNoteSchema).max(PIPELINE_LIMITS.notes),
}).strict()

/** SHA-256 (hex) of a screen's file text as it lies on disk. */
export const screenFileHash = (content: string): string => sha256Hex(content)

export type AcceptanceState = "none" | "valid" | "design-changed" | "shots-changed"

/**
 * Is the acceptance still true? It holds while the screen's file is the one the owner saw and the screen's pictures are exactly the ones
 * the owner looked at: a newer shot (a replaced slot, a new state or window) or a vanished one breaks it.
 */
export function acceptanceState(acc: ScreenAcceptance | null | undefined, screenHash: string, shotIds: readonly string[]): AcceptanceState {
  if (!acc) return "none"
  if (acc.hash !== screenHash) return "design-changed"
  const a = [...acc.shotIds].sort()
  const b = [...shotIds].sort()
  return a.length === b.length && a.every((id, i) => id === b[i]) ? "valid" : "shots-changed"
}

/** Add a note; past the per-screen cap the oldest note of that screen goes, past the project cap the oldest of all. */
export function addNote(current: readonly ScreenNote[], note: ScreenNote): ScreenNote[] {
  let next = [...current, note]
  const own = next.filter((n) => n.screen === note.screen).sort((a, b) => a.at - b.at)
  if (own.length > PIPELINE_LIMITS.notesPerScreen) next = next.filter((n) => !own.slice(0, own.length - PIPELINE_LIMITS.notesPerScreen).includes(n))
  if (next.length > PIPELINE_LIMITS.notes) next = [...next].sort((a, b) => a.at - b.at).slice(next.length - PIPELINE_LIMITS.notes)
  return next
}

// ---- the build status of a screen ----
export const SCREEN_BUILD_STATUSES = ["planned", "in_progress", "built", "drifted", "accepted"] as const
export type ScreenBuildStatus = (typeof SCREEN_BUILD_STATUSES)[number]

export interface ScreenBuildFacts {
  /** The code scan found the screen's source: a route matched to it, with a file. */
  sourceFound: boolean
  /** An agent holds the screen (an active claim). */
  claimed: boolean
  /** A build task of the screen is running (started, not finished). */
  taskRunning: boolean
  /** Blocking findings on the screen: schema rules and code rules. */
  blocking: number
  /** Drift items of the screen that are facts (guesses with `probable` are not counted). */
  drift: number
  acceptance?: ScreenAcceptance | null
  /** The hash of the screen's design file now, and the ids of its shots now. */
  screenHash: string
  shotIds: readonly string[]
}

export interface ScreenBuildVerdict {
  status: ScreenBuildStatus
  acceptance: AcceptanceState
}

/**
 * planned: no source found in the code. in progress: claimed, or a task of the screen runs. built: the source is found and the checks
 * are clean. drifted: found, but a blocking finding or a drift fact stands. accepted: built, and the owner's acceptance still holds
 * (an edit of the screen file or a newer shot ended it, and the screen reads «built» again). Work in progress wins over everything:
 * a screen somebody holds is in progress whatever it was before.
 */
export function screenBuildStatus(f: ScreenBuildFacts): ScreenBuildVerdict {
  const acceptance = acceptanceState(f.acceptance, f.screenHash, f.shotIds)
  if (f.claimed || f.taskRunning) return { status: "in_progress", acceptance }
  if (!f.sourceFound) return { status: "planned", acceptance }
  if (f.blocking > 0 || f.drift > 0) return { status: "drifted", acceptance }
  return { status: acceptance === "valid" ? "accepted" : "built", acceptance }
}

export type PipelineCounts = Record<ScreenBuildStatus, number> & { total: number; unbuilt: number; awaiting: number }

/** `unbuilt`: planned and in progress. `awaiting`: built and not yet accepted (what waits for the owner). */
export function pipelineCounts(statuses: readonly ScreenBuildStatus[]): PipelineCounts {
  const out = { planned: 0, in_progress: 0, built: 0, drifted: 0, accepted: 0, total: statuses.length, unbuilt: 0, awaiting: 0 }
  for (const s of statuses) out[s]++
  out.unbuilt = out.planned + out.in_progress
  out.awaiting = out.built
  return out
}

// ---- what design.get and the tab show ----
export interface PipelineScreenView {
  key: string
  status: ScreenBuildStatus
  /** How the owner's acceptance stands: valid, none, or why it ended. */
  acceptance: AcceptanceState
  acceptedAt?: number
  /** The latest build task of the screen, when plan_build made one. */
  task?: { id: string; status: string }
  /** Pictures attached to the screen; `thumbnail` is the address the Screens map shows. */
  shots: number
  thumbnail?: string
  /** The latest notes written to the card (newest last), at most 3; all of them: design.notes. */
  notes: ScreenNote[]
  notesTotal: number
}
export interface PipelineView {
  screens: PipelineScreenView[]
  counts: PipelineCounts
  /** Approved screens with no code yet: what plan_build would plan now (before its other checks). */
  buildable: number
}

const ruPlural = (n: number, one: string, few: string, many: string): string => {
  const m10 = n % 10, m100 = n % 100
  return `${n} ${m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many}`
}

/**
 * The one line the orchestrator is told about the design:
 * «дизайн: бренд утверждён, UX-схема утверждена, 14 экранов, 3 не построены, 2 ждут приёмки, 5 нарушений».
 * `unbuilt` counts planned and in-progress screens, `awaiting` the built ones the owner has not accepted.
 */
export function pipelineContextLine(input: { brand: "approved" | "proposed" | "none"; ux: "approved" | "proposed" | "none"; screens: number; unbuilt: number; awaiting: number; violations: number }): string {
  const status = (s: "approved" | "proposed" | "none", approved: string, proposed: string, none: string) => (s === "approved" ? approved : s === "proposed" ? proposed : none)
  const parts = [
    // i18n-ignore: the model-facing one-line context, not UI
    status(input.brand, "бренд утверждён", "бренд на утверждении", "бренда нет"),
    // i18n-ignore: the model-facing one-line context, not UI
    status(input.ux, "UX-схема утверждена", "UX-схема на утверждении", "UX-схемы нет"),
    // i18n-ignore: the model-facing one-line context, not UI
    ruPlural(input.screens, "экран", "экрана", "экранов"),
    // i18n-ignore: the model-facing one-line context, not UI
    input.unbuilt === 1 ? "1 не построен" : `${input.unbuilt} не построены`,
    // i18n-ignore: the model-facing one-line context, not UI
    input.awaiting === 1 ? "1 ждёт приёмки" : `${input.awaiting} ждут приёмки`,
    // i18n-ignore: the model-facing one-line context, not UI
    ruPlural(input.violations, "нарушение", "нарушения", "нарушений"),
  ]
  // i18n-ignore: the model-facing one-line context, not UI
  return `дизайн: ${parts.join(", ")}`
}

// ---- impact ----
export const IMPACT_KINDS = ["request", "table", "column", "token", "component", "screen", "action", "journey", "process", "service", "queue"] as const
export type ImpactKind = (typeof IMPACT_KINDS)[number]
export interface ImpactHit {
  key: string
  /** Steps from the changed node (1 = touches it directly). */
  depth: number
  /** The node it was reached through: the one nearer to the changed node. */
  via: string
}
export interface ImpactTask { taskId: string; title: string; status: string; key: string }
export interface ImpactResult {
  ok: true
  /** The key as understood (an endpoint written as «GET /x» becomes `endpoint:GET /x`). */
  key: string
  kind: ImpactKind
  groups: {
    screens: ImpactHit[]
    components: ImpactHit[]
    journeys: ImpactHit[]
    actions: ImpactHit[]
    tokens: ImpactHit[]
    requests: ImpactHit[]
    tables: ImpactHit[]
    others: ImpactHit[]
  }
  /** Hits per group before the listing cap. */
  counts: Record<keyof ImpactResult["groups"], number>
  total: number
  /** Every key hit, sorted: the flat list the first version of impact answered with. */
  dependents: string[]
  truncated: boolean
  /** Build tasks of the screens and requests that are hit. */
  tasks: ImpactTask[]
  /** What could not be said exactly (a column named only by its table, for instance). */
  notes: string[]
}

// ---- the plan_build answer ----
export const SKIP_CODES = ["not-approved", "changed-after-approval", "already-built", "request-missing", "request-not-approved", "server-task-missing"] as const
export type SkipCode = (typeof SKIP_CODES)[number]
export interface PlannedBuildTask {
  kind: "base" | "screen" | "server"
  /** The idempotency key: the same plan twice makes each task once. */
  key: string
  title: string
  screen?: string
  /** The route section a screen is grouped in. */
  section?: string
  scopePaths: string[]
  /** Keys of the tasks it waits for (the base task and the server tasks of its requests). */
  dependsOn: string[]
  /** Set after creation (or when the task already existed). */
  taskId?: string
  created?: boolean
  error?: string
}
export interface BuildPlanView {
  ok: true
  /** Nothing was created: a dry run, or `create` was refused (`blocked`). */
  dryRun: boolean
  blocked?: { code: "brand-not-approved" | "ux-not-approved" | "nothing-designed" | "design-uncommitted" | "code-uncommitted"; message: string }
  /** A new project needs an approved brand; an existing one only warns. */
  warnings: string[]
  tasks: PlannedBuildTask[]
  skipped: { screen: string; code: SkipCode; reason: string }[]
  /** Screens past the per-call cap; call again for the next ones. */
  deferred: number
  counts: { base: number; screens: number; server: number; skipped: number }
}
