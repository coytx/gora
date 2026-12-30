/** Runs one call of the `design` tool. Never throws: every failure is `{ ok: false, error }`. */
import { z } from "zod"
import type { KvSqlite } from "../db/kv"
import {
  canonicalEndpointRef, dependentsOf, deriveLinks, designFilePath, DESIGN_LIMITS, isSlug, parseDesignKey, SCREEN_STATES, screenOfKey, serializeDesignFile,
  type DesignFileKind, type ScreenAction,
} from "../../../shared/design"
import { acceptanceState, screenFileHash, shotsOfScreen } from "../../../shared/design-pipeline"
import { buildStructureView } from "../structure/view"
import { archiveBrand, historyNewestFirst } from "./direction"
import { resolveEndpointRef } from "../structure/merge-logic"
import { isEnabledFor, resolveChatInfo, type ChatRootInfo, type ProjectToolContextLike } from "../structure/tool-run"
import { stageStates } from "./approval"
import { blockingCount, modelOf, runDesignChecks, runStage3Checks, type DesignRuleReport } from "./checks"
import { claimOn, claimScreens, dropClaims, loadApprovals, loadClaims, releaseScreens } from "./profile-store"
import { impactTaskEntries, runPlanBuild, type BuildDeps } from "./pipeline/build"
import { computeImpact } from "./pipeline/impact"
import { dropScreenState, loadDesignTasks, loadPipelineState, notesOf, screensOfTaskChat } from "./pipeline/state"
import { attachShot, dropShots, liveShots, ShotError, type ShotDeps } from "./shots"
import { extractAnswer, refreshAnswer } from "./scan/answers"
import { applyAdoption, planExtract, type ExtractKind } from "./scan/extract"
import { matchRoutesToScreens } from "./scan/match"
import { ensureScan, refreshScan, type ScanRoots, type ScanServiceDeps } from "./scan/service"
import { switchedDesignTool } from "./native-tool"
import { snapshotOf } from "./snapshot"
import {
  DESIGN_DATA_NOTICE, DESIGN_FORMAT_GUIDE, DESIGN_QUOTE_NOTICE, DESIGN_TASK_FIELDS, designActionsFor, designShapeFor, type DesignRole,
} from "./tool-definitions"
import { BRAND_HELP } from "./brand-format"
import { syncBrandToCanvas } from "./canvas-brand-sync"
import {
  DesignStoreError, deleteDesignFile, readDesignModel, withDesignLock, writeDesignFile, type LoadedDesign,
} from "./store"

export interface DesignToolDeps {
  now?: () => number
  sqlite?: KvSqlite
  /** The chat's project and folders; default: the database. */
  resolveRoot?: (chatId: string) => ChatRootInfo | null
  /** Overrides the project toggle (tests). */
  enabled?: boolean | ((projectId: string) => boolean)
  /** The weak-model short action set. */
  short?: boolean
  /** The server plan's endpoints for `bind`; default: the structure view of the project. */
  endpoints?: (projectId: string, ref: string) => EndpointMatch
  /** The code scan's seams (the server's requests, the branch, budgets); default: the structure view, git, the standard budget. */
  scan?: ScanServiceDeps
  /** plan_build's seams (task creation, the structure view, git); default: the project orchestrator, the structure view, git. */
  build?: BuildDeps
  /** attach_shot's seams (the asset store, the folders previews are written to); default: the process-wide store and the profile's preview folder. */
  shots?: ShotDeps
}

export interface EndpointMatch { exact: string | null; candidates: string[] }

type Args = {
  action: string
  key?: string
  keys?: string[]
  data?: Record<string, unknown>
  replace?: boolean
  manifest?: Record<string, unknown>
  endpoint?: string
  dataId?: string
  planned?: boolean
  adopt?: boolean
  create?: boolean
  withServer?: boolean
  state?: string
  viewport?: "phone" | "tablet" | "desktop"
  theme?: "light" | "dark"
  path?: string
  prefix?: string
  only?: ExtractKind[]
  note?: string
  include?: ("format" | "links")[]
  filter?: { kind?: "components" | "screens" | "journeys" | "brand-history"; search?: string }
}

const LIST_CAP = 200
const LINKS_CAP = 300
const WRITE_NOTE = "Written into this working copy; the files reach the branch only when committed. The owner sees it in the Схема (Blueprint) tab." // i18n-ignore: instructions for the model

const REPORT_NOTE = "block violations stop a task from reporting done for its screen; warn is reported; hint is a suggestion. Code rules (bound requests, raw values, calls, token drift, anti-slop lint) come from a scan of the working copy: check scans again when files changed, a write shows the last scan." // i18n-ignore: instructions for the model

const fail = (error: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ok: false, error, ...extra })
const issueText = (issues: { path: string; message: string }[]) => issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ")
const ISSUES_CAP = 40
/** A refused write: ALL problems at once (path and message, capped, with the real count) and, for a brand, its shape so one more call can fix everything. */
function invalid(kind: string, ser: { issues: { path: string; message: string }[]; total?: number }): Record<string, unknown> {
  const total = ser.total ?? ser.issues.length
  const shown = ser.issues.slice(0, ISSUES_CAP)
  return fail(`The ${kind} is not valid (${total} problem${total === 1 ? "" : "s"}): ${issueText(shown)}${total > shown.length ? `; and ${total - shown.length} more` : ""}`, {
    issues: shown, issueCount: total,
    ...(kind === "brand" ? { format: BRAND_HELP, note: "Fix every problem listed in ONE call; the shape and a valid example are in format." } : {}), // i18n-ignore: instructions for the model
  })
}

/** Shallow merge of the fields an agent gave onto an entity: a given field replaces, null drops. */
function mergeFields(base: Record<string, unknown> | undefined, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(base ?? {}) }
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k]
    else out[k] = v
  }
  return out
}

const kindOfKey = (key: string): DesignFileKind | null => {
  if (key === "brand") return "brand"
  if (/^brand-option:/.test(key)) return "brandOption"
  const p = parseDesignKey(key)
  return p?.kind === "component" ? "component" : p?.kind === "screen" ? "screen" : p?.kind === "journey" ? "journey" : null
}

function entityOf(loaded: LoadedDesign, kind: DesignFileKind, key: string): Record<string, unknown> | undefined {
  const list: readonly { key: string }[] =
    kind === "brand" ? (loaded.brand ? [loaded.brand] : []) : kind === "brandOption" ? loaded.brandOptions : kind === "component" ? loaded.components : kind === "screen" ? loaded.screens : loaded.journeys
  return list.find((e) => e.key === key) as Record<string, unknown> | undefined
}

export async function runDesignTool(rawArgs: unknown, context: ProjectToolContextLike, role: DesignRole, deps: DesignToolDeps = {}): Promise<Record<string, unknown>> {
  const typescript = () => runInNode(rawArgs, context, role, deps)
  // injected seams (tests) have no counterpart in gora-core
  const plain = Object.entries(deps).every(([key, value]) => key === "short" || value === undefined)
  return plain ? switchedDesignTool(rawArgs, context, role, deps.short === true, typescript) : typescript()
}

async function runInNode(rawArgs: unknown, context: ProjectToolContextLike, role: DesignRole, deps: DesignToolDeps): Promise<Record<string, unknown>> {
  try {
    const parsed = z.object(designShapeFor(deps.short === true)).safeParse(rawArgs ?? {})
    if (!parsed.success) return fail(parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "))
    const args = parsed.data as unknown as Args
    const info = (deps.resolveRoot ?? resolveChatInfo)(context.chatId)
    if (!info) return fail("This chat has no project, so there is no design")
    if (!isEnabledFor(info.projectId, deps)) return fail("The structure map is off for this project (the owner can turn it on in the project settings)")
    if (!(designActionsFor(role, deps.short === true) as readonly string[]).includes(args.action)) return fail(`Action "${args.action}" is not available to ${role === "task" ? "a task" : "an orchestrator"} agent${deps.short ? " (short action set)" : ""}`)
    const call = new Call(args, context, role, info, deps)
    const write = ["set_brand", "set_component", "set_screen", "set_journey", "bind", "remove"].includes(args.action) || (args.action === "extract" && args.adopt === true)
    return await (write ? withDesignLock(info.root, () => call.run()) : call.run())
  } catch (error) {
    if (error instanceof DesignStoreError) return fail(error.message, { code: error.code })
    return fail(error instanceof Error ? error.message : String(error), rawFormat(rawArgs))
  }
}

/** A failed get that asked for the format still carries it. */
function rawFormat(raw: unknown): Record<string, unknown> {
  const a = raw as { action?: unknown; include?: unknown } | null
  return a?.action === "get" && Array.isArray(a.include) && a.include.includes("format") ? { format: DESIGN_FORMAT_GUIDE } : {}
}

class Call {
  readonly now: number
  constructor(
    readonly args: Args, readonly context: ProjectToolContextLike, readonly role: DesignRole, readonly info: ChatRootInfo, readonly deps: DesignToolDeps,
  ) { this.now = (deps.now ?? Date.now)() }

  /** A task agent writes only in a working copy of its own (the project's main copy is the orchestrator's). */
  private ownCopyError(): string | null {
    return this.role === "task" && this.info.root === this.info.projectPath ? "This chat has no working copy of its own, so a task agent cannot write the design here" : null
  }

  private claimedByMe(key: string): boolean {
    return claimOn(this.info.projectId, key, this.now, this.deps.sqlite)?.by === this.context.chatId
  }

  async run(): Promise<Record<string, unknown>> {
    switch (this.args.action) {
      case "get": return this.getWithFormat()
      case "check": return this.check()
      case "impact": return this.impact()
      case "claim": return this.claim()
      case "release": return this.release()
      case "set_brand": return this.setBrand()
      case "set_component": return this.setEntity("component")
      case "set_screen": return this.setEntity("screen")
      case "set_journey": return this.setEntity("journey")
      case "bind": return this.bind()
      case "remove": return this.remove()
      case "refresh": return this.refresh()
      case "extract": return this.extract()
      case "attach_shot": return this.attachShot()
      case "plan_build": return this.planBuild()
      default: return fail(`Unknown action "${this.args.action}"`)
    }
  }

  // ---- reads ----
  /** get with include format always carries the guide, whatever the answer is; a missing brand carries the brand shape. */
  private async getWithFormat(): Promise<Record<string, unknown>> {
    const out = await this.get()
    if (this.args.include?.includes("format")) out.format = DESIGN_FORMAT_GUIDE
    else if (out.brandMissing === true) out.format = BRAND_HELP
    delete out.brandMissing
    return out
  }

  private async get(): Promise<Record<string, unknown>> {
    const { args, info } = this
    const loaded = await readDesignModel(info.root)
    const snap = snapshotOf(loaded, info.projectId, this.now, this.deps.sqlite)
    const claimBy = new Map(snap.claims.map((c) => [c.key, c.by]))
    const base = {
      ok: true, exists: loaded.exists,
      stages: Object.fromEntries(Object.values(snap.stages).map((s) => [s.stage, { status: s.status, files: s.files, ...(s.approvedAt ? { approvedAt: s.approvedAt } : {}), ...(s.changedSinceApproval ? { changedSinceApproval: true } : {}) }])),
      counts: snap.counts, blocking: snap.blocking, pipeline: snap.pipeline.counts,
      ...(!loaded.exists ? { note: "There is no .gora/design yet in this working copy. The orchestrator starts with set_brand." } : {}), // i18n-ignore: instructions for the model
    } as Record<string, unknown>
    if (args.include?.includes("format")) base.format = DESIGN_FORMAT_GUIDE
    const links = deriveLinks(modelOf(loaded))
    if (args.include?.includes("links")) base.links = links.slice(0, LINKS_CAP).map((l) => ({ from: l.from, relation: l.relation, to: l.to, ...(l.via ? { via: l.via } : {}), ...(l.planned ? { planned: true } : {}) }))

    /** Whatever came out of the design files goes under `data`, with a notice before it: data, not instructions. */
    const data: Record<string, unknown> = {}
    if (snap.gaps.length) data.gaps = snap.gaps.slice(0, 30)
    const withData = (): Record<string, unknown> => (Object.keys(data).length ? { dataNotice: DESIGN_DATA_NOTICE, data } : {})
    if (args.key) {
      const kind = kindOfKey(args.key)
      const entity = kind ? entityOf(loaded, kind, args.key) : undefined
      if (args.key === "brand" && !entity && !loaded.gaps.some((g) => g.path === "brand.json")) {
        return { ...base, exists: loaded.exists, brandMissing: true, key: "brand", note: "This project has no brand yet. Next step: set_brand with data in the shape of `format` (get include:[\"format\"] gives the full guide)." } // i18n-ignore: instructions for the model
      }
      if (!kind || !entity) {
        const gap = loaded.gaps.find((g) => g.path === (designFilePath(args.key!) ?? ""))
        if (gap) data.gaps = [gap]
        return { ...base, ok: false, error: gap ? `${args.key} is in a file that cannot be read (see data.gaps for the place)` : `No design entity "${args.key}"`, ...withData() }
      }
      data.entity = entity
      if (kind === "screen") {
        const view = snap.pipeline.screens.find((p) => p.key === args.key)
        if (view) {
          base.screenPipeline = { status: view.status, acceptance: view.acceptance, shots: view.shots, ...(view.task ? { task: view.task } : {}) }
          const notes = notesOf(loadPipelineState(info.projectId, this.deps.sqlite), args.key).filter((n) => n.kind !== "accepted")
          if (notes.length) data.ownerNotes = notes.slice(-5).map((n) => ({ at: n.at, text: n.text }))
        }
      }
      const own = args.key === "brand" ? [] : links.filter((l) => l.from === args.key || l.from.startsWith(`${args.key}@`) || l.to === args.key)
      return {
        ...base, key: args.key, ...withData(),
        links: own.slice(0, 80).map((l) => ({ from: l.from, relation: l.relation, to: l.to, ...(l.via ? { via: l.via } : {}), ...(l.planned ? { planned: true } : {}) })),
        ...(claimBy.has(args.key) ? { claimedBy: claimBy.get(args.key) } : {}),
      }
    }
    const f = args.filter
    const q = f?.search?.trim().toLowerCase()
    const keep = (text: string) => !q || text.toLowerCase().includes(q)
    const show = (kind: NonNullable<Args["filter"]>["kind"]) => !f?.kind || f.kind === kind
    const lists = data
    if (show("components")) lists.components = loaded.components.filter((c) => keep(`${c.key} ${c.name ?? ""} ${c.purpose}`)).slice(0, LIST_CAP).map((c) => ({ key: c.key, ...(c.name ? { name: c.name } : {}), purpose: c.purpose, states: c.states.map((s) => s.id) }))
    if (show("screens")) {
      lists.screens = loaded.screens.filter((s) => keep(`${s.key} ${s.name ?? ""} ${s.route} ${s.purpose}`)).slice(0, LIST_CAP).map((s) => ({
        key: s.key, route: s.route, purpose: s.purpose, states: s.states.map((x) => x.id), actions: s.actions.length,
        planned: s.actions.filter((a) => a.planned).length + s.data.filter((d) => d.planned).length,
        ...(claimBy.has(s.key) ? { claimedBy: claimBy.get(s.key) } : {}),
      }))
    }
    if (show("journeys")) lists.journeys = loaded.journeys.filter((j) => keep(`${j.key} ${j.name ?? ""} ${j.purpose}`)).slice(0, LIST_CAP).map((j) => ({ key: j.key, purpose: j.purpose, steps: j.steps.length, successEnd: j.successEnd }))
    if (show("brand-history")) lists.brandHistory = historyNewestFirst(loaded.brandOptions).map((o) => ({ key: o.key, ...(o.archivedAt ? { archivedAt: o.archivedAt } : {}), ...(o.title ? { title: o.title } : {}), ...(o.summary ? { summary: o.summary } : {}), ...(o.mood ? { mood: o.mood } : {}), ...(o.fonts ? { fonts: o.fonts } : {}), ...(o.palette ? { palette: o.palette } : {}), ...(o.rationale ? { rationale: o.rationale } : {}) }))
    const brand = loaded.brand
    if (loaded.manifest) data.manifest = loaded.manifest
    if (!f?.kind && brand) {
      data.brand = {
        essence: brand.essence, tone: brand.tone, ...(brand.summary ? { summary: brand.summary } : {}), ...(brand.mood ? { mood: brand.mood } : {}),
        ...(brand.fonts ? { fonts: brand.fonts } : {}), ...(brand.directionRules ? { directionRules: brand.directionRules } : {}), ...(brand.rationale ? { rationale: brand.rationale } : {}),
        ...(brand.palette ? { palette: brand.palette } : {}), ...(brand.paletteDark ? { paletteDark: brand.paletteDark } : {}),
        tokens: brand.tokens.length, typeScale: brand.typeScale.length, rules: brand.rules.length, prohibitions: brand.prohibitions.length,
      }
    }
    // the hint of an empty design (where to begin) must not be overwritten by the generic one
    const listNote = "get with key returns one entity in full (key brand: the whole brand)." // i18n-ignore: instructions for the model
    return {
      ...base,
      ...withData(),
      note: typeof base.note === "string" ? `${base.note} ${listNote}` : listNote,
    }
  }

  private async check(): Promise<Record<string, unknown>> {
    const loaded = await readDesignModel(this.info.root)
    const only = this.args.key ? screenOfKey(this.args.key) ?? this.args.key : undefined
    return this.report(loaded, only, { ok: true }, "fresh")
  }

  /**
   * What a change to a request, table, column, token, component, screen, action, journey or process touches: the screens, components,
   * journeys, actions, tokens, requests and tables it reaches (transitively, cycle safe) and the build tasks of the ones hit.
   */
  private async impact(): Promise<Record<string, unknown>> {
    const raw = this.args.key
    if (!raw) return fail("impact needs key (a token, component, screen, action, journey or process key, a request such as \"GET /api/orders\", a table table:orders or a column table:orders.status)") // i18n-ignore: instructions for the model
    const loaded = await readDesignModel(this.info.root)
    let view: ReturnType<typeof buildStructureView> | null = null
    try {
      view = buildStructureView(this.info.projectId, this.now, { sqlite: this.deps.sqlite })
    } catch { view = null }
    const tasks = await impactTaskEntries(this.info.projectId, view, { sqlite: this.deps.sqlite, ...this.deps.build }).catch(() => [])
    const out = computeImpact(raw, { model: modelOf(loaded), view, tasks })
    return out.ok ? { ...out, note: "Hits are listed nearest first with the node each was reached through; navigation between screens does not carry a request change on." } : out // i18n-ignore: instructions for the model
  }

  /** Attach a screenshot the preview tools made to a screen state: validated, copied into the profile, referenced per state, window and theme. */
  private async attachShot(): Promise<Record<string, unknown>> {
    const { args, info } = this
    if (!args.key) return fail("attach_shot needs key (the screen key), state, viewport, theme and path (the file preview_screenshot returned)") // i18n-ignore: instructions for the model
    if (parseDesignKey(args.key)?.kind !== "screen") return fail(`"${args.key}" is not a screen key`)
    if (!args.state || !args.viewport || !args.theme || !args.path) return fail("attach_shot needs state, viewport (phone, tablet or desktop), theme (light or dark) and path") // i18n-ignore: instructions for the model
    const loaded = await readDesignModel(info.root)
    const screen = loaded.screens.find((s) => s.key === args.key)
    if (!screen) return fail(`No screen ${args.key} in this working copy`)
    if (this.role === "task" && !this.claimedByMe(args.key) && !screensOfTaskChat(loadDesignTasks(info.projectId, this.deps.sqlite), this.context.chatId).includes(args.key)) {
      return fail(`Claim ${args.key} first; a task agent attaches pictures only to a screen it holds or was given`) // i18n-ignore: instructions for the model
    }
    const content = loaded.files.find((f) => f.path === designFilePath(args.key!))?.content ?? ""
    const state = loadPipelineState(info.projectId, this.deps.sqlite)
    const before = acceptanceState(state.acceptances.find((a) => a.screen === args.key), screenFileHash(content), liveShots(info.projectId, { sqlite: this.deps.sqlite, ...this.deps.shots }).filter((s) => s.screen === args.key).map((s) => s.id))
    try {
      const res = await attachShot({
        projectId: info.projectId, chatId: this.context.chatId, screen: args.key, declaredStates: screen.states.map((s) => s.id),
        state: args.state, viewport: args.viewport, theme: args.theme, path: args.path,
      }, { sqlite: this.deps.sqlite, now: () => this.now, ...this.deps.shots })
      const own = shotsOfScreen(liveShots(info.projectId, { sqlite: this.deps.sqlite, ...this.deps.shots }), args.key)
      const perState = Object.fromEntries([...new Set([...SCREEN_STATES, ...screen.states.map((s) => s.id)])].map((id) => [id, own.filter((s) => s.state === id).length]))
      return {
        ok: true, key: args.key, shot: { id: res.shot.id, state: res.shot.state, viewport: res.shot.viewport, theme: res.shot.theme, bytes: res.shot.bytes },
        replaced: res.replaced !== null, screenShots: res.screenShots, shotsPerState: perState,
        ...(before === "valid" ? { acceptanceReset: true, warning: "The owner had accepted this screen; a newer picture asks for the acceptance again." } : {}), // i18n-ignore: instructions for the model
        note: "The picture is copied into the profile; the owner sees it on the screen card. Attach each state on desktop and phone, light and dark where the app has both.", // i18n-ignore: instructions for the model
      }
    } catch (error) {
      if (error instanceof ShotError) return fail(error.message, { code: `SHOT_${error.code.toUpperCase()}` })
      throw error
    }
  }

  /**
   * «Собрать недостающее»: the tasks that build the approved screens that have no code (and, before them, the brand tokens and base components
   * and the server tasks the screens wait for). Without create:true it only shows the plan.
   */
  private async planBuild(): Promise<Record<string, unknown>> {
    const { args, info } = this
    const loaded = await readDesignModel(info.root)
    const plan = await runPlanBuild({
      projectId: info.projectId, root: info.root, projectPath: info.projectPath, loaded, create: args.create === true, withServer: args.withServer !== false,
      ...(args.keys?.length ? { only: args.keys } : {}),
    }, { sqlite: this.deps.sqlite, now: () => this.now, scan: this.deps.scan, ...this.deps.build })
    return {
      ...plan,
      dataNotice: DESIGN_QUOTE_NOTICE,
      note: plan.blocked ? plan.blocked.message : plan.dryRun // i18n-ignore: instructions for the model
        ? "Nothing was created. Call plan_build again with create:true to make these tasks; the same call twice makes each task once."
        : "Tasks are created and started; each screen task waits for the base task and for the server tasks it lists. The owner accepts finished screens in the tab.",
    }
  }

  private get roots(): ScanRoots {
    return { projectId: this.info.projectId, root: this.info.root, projectPath: this.info.projectPath }
  }

  private get scanDeps(): ScanServiceDeps {
    return { sqlite: this.deps.sqlite, now: () => this.now, ...this.deps.scan }
  }

  /**
   * The rules report of the model (or of one entity), with the stage statuses, merged into `extra`. `code` says how the rules that need
   * code run: "fresh" (check: scan again if anything changed, lint the files of the screen asked about or of the claimed screens),
   * "stored" (a write: only what the last scan stored, no scan, no file read), "none".
   */
  private async report(loaded: LoadedDesign, only: string | undefined, extra: Record<string, unknown>, code: "fresh" | "stored" | "none" = "stored"): Promise<Record<string, unknown>> {
    const rules = runDesignChecks(loaded, only)
    const approvals = loadApprovals(this.info.projectId, this.deps.sqlite)
    const stages = stageStates(loaded, approvals)
    let codeInfo: Record<string, unknown> = {}
    if (code !== "none") {
      const claims = loadClaims(this.info.projectId, this.now, this.deps.sqlite)
      // a task agent is held to its own claims (what the closing gate enforces); the orchestrator sees every claim
      const claimed = new Set(claims.filter((c) => this.role !== "task" || c.by === this.context.chatId).map((c) => c.key))
      const screen = only && parseDesignKey(only)?.kind === "screen" ? only : undefined
      const stage3 = await runStage3Checks(this.roots, loaded, { mode: code, only, claimed, lint: screen ? [screen] : [...claimed], shots: this.deps.shots }, this.scanDeps)
      rules.push(...stage3.reports)
      codeInfo = stage3.scan
        ? { code: { scannedAt: stage3.scan.scannedAt, ...(code === "fresh" ? { rescanned: !stage3.scan.reused } : { asOfLastScan: true }), ...(stage3.scan.truncated ? { truncated: true } : {}) } }
        : stage3.note ? { codeRules: stage3.note } : {}
    }
    const quoted = rules.some((r) => r.violations.length > 0)
    return {
      ...extra,
      // violation texts quote the project's files (paths, names, values): say so, next to the data notice an answer may carry already
      ...(quoted ? { dataNotice: typeof extra.dataNotice === "string" ? `${extra.dataNotice} ${DESIGN_QUOTE_NOTICE}` : DESIGN_QUOTE_NOTICE } : {}),
      rules: rules.map((r: DesignRuleReport) => ({ id: r.id, severity: r.severity, title: r.title, violations: r.violations.slice(0, 40), ...(r.violations.length > 40 ? { more: r.violations.length - 40 } : {}) })),
      blocking: blockingCount(rules),
      stages: Object.fromEntries(Object.values(stages).map((s) => [s.stage, s.status])),
      ...codeInfo,
      ...(loaded.gaps.length && !extra.data ? { dataNotice: quoted ? `${DESIGN_DATA_NOTICE} ${DESIGN_QUOTE_NOTICE}` : DESIGN_DATA_NOTICE, data: { gaps: loaded.gaps.slice(0, 20) } } : {}),
      note: typeof extra.note === "string" ? `${extra.note} ${REPORT_NOTE}` : REPORT_NOTE,
    }
  }

  // ---- the code scan ----
  /** Rescan the working copy, store the result (per project and branch) and answer with a compact drift summary. */
  private async refresh(): Promise<Record<string, unknown>> {
    const loaded = await readDesignModel(this.info.root)
    const out = await refreshScan(this.roots, loaded, this.scanDeps)
    const a = refreshAnswer(out.scan, false)
    return {
      ok: true, ...a.summary, dataNotice: DESIGN_DATA_NOTICE, data: a.data,
      // i18n-ignore: instructions for the model
      note: "The scan is stored for this branch and drives the code rules of check and of the task closing gate. Drift items with probable:true are guesses (never blocking).",
    }
  }

  /**
   * What the code holds that the design does not: screens, tokens, components, reported as found without writing. With adopt:true they are
   * written as drafts (never over an existing or approved entity; the reason is given for every skip). No colour is ever invented: when
   * none can be read from the code the answer is stopAndAsk.
   */
  private async extract(): Promise<Record<string, unknown>> {
    const { args, info } = this
    const loaded = await readDesignModel(info.root)
    const scanned = await ensureScan(this.roots, loaded, this.scanDeps)
    const model = modelOf(loaded)
    const matched = matchRoutesToScreens(scanned.scan.routes, model.screens)
    const routes = scanned.scan.routes.map(({ screenKey: _stale, ...r }) => (matched.has(r.id) ? { ...r, screenKey: matched.get(r.id)! } : r))
    const stages = stageStates(loaded, loadApprovals(info.projectId, this.deps.sqlite))
    const stageOf = (s: "brand" | "ux") => (stages[s].files === 0 ? ("none" as const) : stages[s].status)
    const plan = planExtract({
      facts: { routes, tokens: scanned.scan.tokens, components: scanned.scan.components, bindings: scanned.scan.bindings },
      model, stages: { brand: stageOf("brand"), ux: stageOf("ux") },
      options: { ...(args.only ? { only: args.only } : {}), ...(args.prefix ? { prefix: args.prefix } : {}) },
    })
    // i18n-ignore: instructions for the model
    const noStack = "No Next, react-router or Tailwind 4 app was recognised in this working copy: nothing could be extracted."
    const base = { ok: true, scannedAt: scanned.scan.scannedAt, ...(scanned.scan.stacks.length ? { stacks: scanned.scan.stacks } : { warning: noStack }) }
    // i18n-ignore: instructions for the model
    const stopNote = "Stop and ask the owner (stopAndAsk): do not invent brand colours."
    if (!args.adopt) {
      const a = extractAnswer(plan)
      // i18n-ignore: instructions for the model
      const note = plan.stopAndAsk ? stopNote : "Nothing was written. Call extract again with adopt:true (optionally prefix and only) to write the found items as drafts."
      return { ...base, ...a.summary, dataNotice: DESIGN_DATA_NOTICE, data: a.data, note }
    }
    const written = await applyAdoption(info.root, plan, loaded)
    const after = written.written.length ? await readDesignModel(info.root) : loaded
    const a = extractAnswer(plan, written)
    // i18n-ignore: instructions for the model
    const doneNote = `${WRITE_NOTE} The drafts need the owner's review; describe their purpose, states and bindings with set_screen / set_component.`
    return this.report(after, undefined, {
      ...base, ...a.summary, dataNotice: DESIGN_DATA_NOTICE, data: { ...a.data, ...(after.gaps.length ? { gaps: after.gaps.slice(0, 20) } : {}) },
      ...this.approvalNote(stages, after),
      note: plan.stopAndAsk ? stopNote : doneNote,
    }, "stored")
  }

  // ---- claims ----
  private async claim(): Promise<Record<string, unknown>> {
    const { args, info } = this
    if (!args.keys?.length) return fail("claim needs keys (screen keys such as screen:web/orders.list)")
    const loaded = await readDesignModel(info.root)
    const known = new Set(loaded.screens.map((s) => s.key))
    const rejected: { key: string; reason: string }[] = []
    const ok: string[] = []
    for (const key of args.keys) {
      if (parseDesignKey(key)?.kind !== "screen") rejected.push({ key, reason: "not a screen key" })
      else if (!known.has(key)) rejected.push({ key, reason: "no such screen in this working copy (commit or merge the schema first)" })
      else ok.push(key)
    }
    const res = claimScreens(info.projectId, this.context.chatId, ok, args.note, this.now, this.deps.sqlite)
    for (const r of res.rejected) rejected.push({ key: r.key, reason: `claimed by another agent until ${new Date(r.until).toISOString()}` })
    return { ok: true, claimed: res.claimed.map((c) => c.key), expiresAt: res.claimed[0]?.expiresAt, rejected, hours: DESIGN_LIMITS.claimTtlMs / 3_600_000 }
  }

  private release(): Promise<Record<string, unknown>> {
    const released = releaseScreens(this.info.projectId, this.context.chatId, this.args.keys?.length ? this.args.keys : "all", this.now, this.deps.sqlite)
    return Promise.resolve({ ok: true, released })
  }

  // ---- writes ----
  /** Validate, merge and write one entity; the answer carries the violations and the approval status. */
  private async writeEntity(kind: DesignFileKind, key: string, patch: Record<string, unknown>, mode: "merge" | "replace" = "merge"): Promise<Record<string, unknown>> {
    const { info } = this
    const rel = designFilePath(key)
    if (!rel) return fail(`"${key}" is not a key with a file of its own`)
    if (patch.key !== undefined && patch.key !== key) return fail(`data.key "${String(patch.key)}" does not match key "${key}"; leave key out of data`)
    const loaded = await readDesignModel(info.root)
    const beforeStages = stageStates(loaded, loadApprovals(info.projectId, this.deps.sqlite))
    const existing = entityOf(loaded, kind, key)
    const merged = { ...(mode === "replace" ? mergeFields(undefined, patch) : mergeFields(existing, patch)), key }
    const ser = serializeDesignFile(kind, merged)
    if (!ser.ok) return invalid(kind, ser)
    const oldText = loaded.files.find((f) => f.path === rel)?.content
    const changed = oldText !== ser.text
    if (changed) await writeDesignFile(info.root, rel, ser.text, loaded)
    const after = changed ? await readDesignModel(info.root) : loaded
    return this.report(after, key, {
      ok: true, key, path: `.gora/design/${rel}`, changed, created: oldText === undefined,
      ...this.approvalNote(beforeStages, after),
      note: WRITE_NOTE,
    })
  }

  /** What a write did to the owner's approvals: the stage it belongs to reads «proposed» if it was approved before. */
  private approvalNote(before: ReturnType<typeof stageStates>, after: LoadedDesign): Record<string, unknown> {
    const now = stageStates(after, loadApprovals(this.info.projectId, this.deps.sqlite))
    const lost = (Object.keys(before) as (keyof typeof before)[]).filter((s) => before[s].status === "approved" && now[s].status === "proposed")
    return lost.length ? { approvalReset: lost, warning: `The owner's approval of ${lost.join(", ")} no longer holds: the stage is proposed again and needs the owner's approval in the tab.` } : {} // i18n-ignore: instructions for the model
  }

  private async setBrand(): Promise<Record<string, unknown>> {
    const { args } = this
    if (!args.data && !args.manifest) return fail("set_brand needs data (the brand fields) and/or manifest (design.json)")
    if (args.replace && !args.data) return fail("replace:true needs data: the whole new brand")
    const out: Record<string, unknown>[] = []
    if (args.manifest) {
      const loaded = await readDesignModel(this.info.root)
      const merged = mergeFields(loaded.manifest as Record<string, unknown> | null ?? { version: 1, apps: [] }, args.manifest)
      const ser = serializeDesignFile("manifest", merged)
      if (!ser.ok) return invalid("manifest", ser)
      if (loaded.files.find((f) => f.path === "design.json")?.content !== ser.text) await writeDesignFile(this.info.root, "design.json", ser.text, loaded)
      out.push({ manifest: "design.json" })
    }
    if (!args.data) return { ok: true, written: out, note: WRITE_NOTE }
    const result = args.replace ? await this.replaceBrand(args.data) : await this.writeEntity("brand", "brand", args.data)
    // the brand into the canvas: its colours, steps and radii become the variables boards read ($accent, pad=m, r=l)
    const canvas = result.ok === true ? await syncBrandToCanvas(this.info.root, (await readDesignModel(this.info.root)).brand as never) : null
    const full = canvas?.synced ? { ...result, canvasVariables: canvas.variables } : result
    return out.length ? { ...full, manifestWritten: true } : full
  }

  /**
   * A new brand in place of the current one: `data` is the whole brand (nothing is merged from the old one), and the old brand is kept in the
   * history first (the last five stay). A brand that would not be valid is refused before anything is archived, so a refused write loses nothing.
   */
  private async replaceBrand(data: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { info } = this
    if (data.key !== undefined && data.key !== "brand") return fail(`data.key "${String(data.key)}" does not match key "brand"; leave key out of data`)
    const check = serializeDesignFile("brand", { ...data, key: "brand" })
    if (!check.ok) return invalid("brand", check)
    if (new TextEncoder().encode(check.text).length > DESIGN_LIMITS.fileBytes) return fail(`The brand would be larger than ${DESIGN_LIMITS.fileBytes} bytes; make it shorter`)
    const loaded = await readDesignModel(info.root)
    const kept = loaded.files.find((f) => f.path === "brand.json")?.content === check.text ? null : await archiveBrand(info.root, loaded, this.now)
    const result = await this.writeEntity("brand", "brand", data, "replace")
    return kept ? { ...result, archived: kept.archived, ...(kept.evicted.length ? { evicted: kept.evicted } : {}) } : result
  }

  private async setEntity(kind: "component" | "screen" | "journey"): Promise<Record<string, unknown>> {
    const { args, role } = this
    if (!args.key) return fail(`set_${kind} needs key`)
    if (kindOfKey(args.key) !== kind) return fail(`"${args.key}" is not a ${kind} key`)
    if (!args.data) return fail(`set_${kind} needs data (the ${kind} fields)`)
    if (role === "task") {
      if (kind !== "screen") return fail(`Action set_${kind} is not available to a task agent`)
      const own = this.ownCopyError()
      if (own) return fail(own)
      if (!this.claimedByMe(args.key)) return fail(`Claim ${args.key} first (claim keys: ["${args.key}"]); a task agent writes only a screen it holds`)
      const extra = Object.keys(args.data).filter((k) => !DESIGN_TASK_FIELDS.includes(k))
      if (extra.length) return fail(`A task agent may change only ${DESIGN_TASK_FIELDS.join(" and ")} of a screen (not ${extra.join(", ")}); ask the orchestrator for schema changes`)
      const loaded = await readDesignModel(this.info.root)
      if (!entityOf(loaded, "screen", args.key)) return fail(`${args.key} is not in your working copy; a task agent cannot create screens`)
    }
    return this.writeEntity(kind, args.key, args.data)
  }

  private async bind(): Promise<Record<string, unknown>> {
    const { args, info } = this
    if (!args.key) return fail("bind needs key (an action key screen:...@id, or a screen key with dataId) and endpoint")
    if (!args.endpoint) return fail("bind needs endpoint (\"POST /api/orders/:id/cancel\" or an endpoint key)")
    const p = parseDesignKey(args.key)
    if (!p || (p.kind !== "action" && p.kind !== "screen")) return fail("bind key must be an action key (screen:web/orders.list@cancel) or a screen key with dataId")
    if (p.kind === "screen" && !args.dataId) return fail("bind on a screen needs dataId (the id of the data read to tie)")
    const screenKey = p.kind === "action" ? p.screen : p.key
    if (this.role === "task") {
      const own = this.ownCopyError()
      if (own) return fail(own)
      if (!this.claimedByMe(screenKey)) return fail(`Claim ${screenKey} first; a task agent binds only on a screen it holds`)
    }
    const loaded = await readDesignModel(info.root)
    const screen = loaded.screens.find((s) => s.key === screenKey)
    if (!screen) return fail(`No screen ${screenKey}`)
    let action: ScreenAction | undefined
    if (p.kind === "action") {
      action = screen.actions.find((a) => a.id === p.action)
      if (!action) return fail(`${screenKey} has no action "${p.action}"`)
      if (action.kind !== "mutate") return fail(`Action ${args.key} is ${action.kind}, not a request: only a mutate action is bound (change it with set_screen first)`)
    } else if (!screen.data.some((d) => d.id === args.dataId)) return fail(`${screenKey} has no data read "${args.dataId}"`)

    const ref = args.endpoint.trim()
    const match = (this.deps.endpoints ?? ((id, r) => defaultEndpointMatch(id, r, this.now, this.deps.sqlite)))(info.projectId, ref)
    const canon = canonicalEndpointRef(ref) ?? canonicalEndpointRef(`endpoint:${ref}`)
    if (!match.exact && !(args.planned && canon)) {
      const probe = /^(?:endpoint:)?(?:[a-z0-9-]+\/)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\S+)$/.exec(ref.replace(/\s+/g, " "))
      return {
        ok: true, bound: false, candidates: match.candidates.slice(0, 8),
        ...(canon ? { proposal: { kind: "endpoint", key: canon, ...(probe ? { method: probe[1], path: probe[2] } : {}), summary: (action?.label ?? screen.purpose).slice(0, 120) } } : {}),
        note: canon
          ? "No exact request in the code or the server plan. Pick a candidate, or call bind again with planned:true to store it as planned and add a card for it to the server plan (structure propose_plan)." // i18n-ignore: instructions for the model
          : "The request is not recognised: write it as \"METHOD /path\".", // i18n-ignore: instructions for the model
      }
    }
    const target = match.exact ?? canon!
    const planned = !match.exact
    const patch: Record<string, unknown> = p.kind === "action"
      ? { actions: screen.actions.map((a) => (a.id === p.action ? { ...a, calls: target, ...(planned ? { planned: true } : { planned: undefined }) } : a)) }
      : { data: screen.data.map((d) => (d.id === args.dataId ? { ...d, reads: target, ...(planned ? { planned: true } : { planned: undefined }) } : d)) }
    const result = await this.writeEntity("screen", screenKey, patch)
    return result.ok === false ? result : { ...result, bound: target, planned, ...(planned ? { proposal: { kind: "endpoint", key: target, summary: (action?.label ?? screen.purpose).slice(0, 120) } } : {}) }
  }

  private async remove(): Promise<Record<string, unknown>> {
    const { args, info } = this
    if (!args.key) return fail("remove needs key (a component, screen, journey or brand-option key)")
    const kind = kindOfKey(args.key)
    if (!kind || kind === "brand") return fail(kind === "brand" ? "The brand cannot be removed; replace it with set_brand" : `"${args.key}" is not a component, screen, journey or brand-option key`)
    const rel = designFilePath(args.key)!
    const loaded = await readDesignModel(info.root)
    const beforeStages = stageStates(loaded, loadApprovals(info.projectId, this.deps.sqlite))
    const links = deriveLinks(modelOf(loaded))
    const refs = [...new Set(links.filter((l) => l.to === args.key).map((l) => l.via ?? l.from))].sort()
    const had = await deleteDesignFile(info.root, rel)
    if (!had) return fail(`No design entity "${args.key}"`)
    if (kind === "screen") {
      dropClaims(info.projectId, [args.key], this.now, this.deps.sqlite)
      dropScreenState(info.projectId, [args.key], this.deps.sqlite)
      dropShots(info.projectId, [args.key], { sqlite: this.deps.sqlite, ...this.deps.shots })
    }
    const after = await readDesignModel(info.root)
    return this.report(after, undefined, { ok: true, removed: args.key, referencedBy: refs.slice(0, 60), ...this.approvalNote(beforeStages, after), note: refs.length ? "Those references now point at nothing: fix them or they are reported as violations." : WRITE_NOTE }) // i18n-ignore: instructions for the model
  }
}

/** The structure view's endpoint for a reference an agent wrote, plus a few look-alikes to pick from. */
function defaultEndpointMatch(projectId: string, ref: string, now: number, sqlite?: KvSqlite): EndpointMatch {
  try {
    const view = buildStructureView(projectId, now, { sqlite })
    const exact = resolveEndpointRef(view, ref)
    const probe = /^(?:endpoint:)?(?:[a-z0-9-]+\/)?([A-Z]+) (\S+)$/.exec(ref.trim().replace(/\s+/g, " "))
    const segs = (probe?.[2] ?? "").split("/").filter((s) => s && !s.startsWith(":") && !s.startsWith("{"))
    const last = segs[segs.length - 1]?.toLowerCase()
    const candidates = view.items
      .filter((i) => i.kind === "endpoint" && last && i.key.toLowerCase().includes(last))
      .map((i) => i.key)
    return { exact, candidates: candidates.filter((k) => k !== exact) }
  } catch {
    return { exact: null, candidates: [] }
  }
}
