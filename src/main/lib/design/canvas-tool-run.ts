/**
 * Runs one call of the `canvas` tool. Never throws: every failure
 * is `{ ok: false, error, errors[] }`.
 *
 * A call loads the canvas, runs its actions (one, or `batch`) on a working copy in memory, and only if EVERY action went through writes
 * the touched boards (`dry:true` writes nothing). Errors are collected over the whole call and returned together, each with a hint.
 * The answer is a diff: the scene of what was added in the compact text, what changed (fields), what was removed, the ids that were
 * renamed, and the problems the cheap checks see; `check` and `shot` use headless Chromium for the real layout.
 * Roles: an orchestrator may touch any board that no other agent holds; a task agent only boards it claimed (a new board is claimed by
 * its author), and only in a working copy of its own; shared tokens, styles and components are the orchestrator's.
 */
import { createHash } from "node:crypto"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { DESIGN_LIMITS } from "../../../shared/design"
import { applySafeFixes, checkBoard, type Issue } from "../../../shared/design-canvas/check"
import { lintPage, type PageIssue } from "../../../shared/design-canvas/lint"
import { nodesRev, qaRev, recordCheck, recordCritic, recordShot, reviewGate } from "../../../shared/design-canvas/qa"
import { compactNode, compactTree, expandPatch, expandScene, parentOf, parseSceneTree, reKit, splitKitEdits, subtreeOf, tokenizeLine, WEB_FROM, type CompactCtx, type ExpandCtx, type SceneParent } from "../../../shared/design-canvas/compact"
import { applyBrandToVariables } from "../../../shared/design-canvas/brand-bridge"
import { CANVAS_DIR, CANVAS_LIMITS, nodeLine, parseField, serializeBoard, serializeIndex, serializeRecord, serializeVariables, slugOf } from "../../../shared/design-canvas/format"
import { ensureCanvasFonts, projectFonts, type FontFetchEnv } from "./figma-fonts"
import { importBoardImages, type LocateFile } from "./canvas-media-import"
import { mergePlan, pairOf, PLAN_TEMPLATE, planGate, planOf, type DesignPlan } from "../../../shared/design-canvas/plan"
import { componentRevs, isUiKitBoard, rawElements, UI_KIT_PAGE, unseenComponents } from "../../../shared/design-canvas/uikit"
import { CANVAS_SKILL } from "../../../shared/design-canvas/skill"
import { setFields } from "../../../shared/design-canvas/edit"
import { scalesOf } from "../../../shared/design-canvas/brand-bridge"
import { ensureKit, isKitId, KIT_HELP, kitCatalog, kitIdsUsed, kitPropKeys, makeCompHook, makeCompPrint, type CompLookup } from "../../../shared/design-canvas/kit"
import { FIELD_SCHEMAS, type Board, type CanvasDocument, type CanvasNode, type FieldName } from "../../../shared/design-canvas/model"
import type { RenderOptions } from "../../../shared/design-canvas/render"
import { suggestToken } from "../../../shared/design-canvas/tokens"
import { defaultVariables, GORA_COLLECTION_ID } from "../../../shared/design-canvas/variables"
import { and, eq } from "drizzle-orm"
import { getDatabase, runs } from "../db"
import { isEnabledFor, resolveChatInfo, type ChatRootInfo, type ProjectToolContextLike } from "../structure/tool-run"
import { syncCanvasScreens } from "./canvas-bind"
import { deleteCanvasBoard, mediaOfBoards, readCanvas, readPlan, writeParsedBoard } from "./canvas-store"
import { decodePng, encodePng } from "./png-raster"
import { contactSheetPng, markable, measureBoardFull, withMarks, type BoardMeasure, type MeasureOptions } from "./canvas-tool-render"
import { criticPrompt, criticRubric, parseCritic } from "./canvas-critic"
import { canvasActionsFor, canvasShapeFor, type CanvasAction } from "./canvas-tool-definitions"
import { claimScreens, claimToWrite, releaseScreens } from "./profile-store"
import { placeNewBoard, type SectionBoard } from "../../../shared/design-canvas/sections"
import { DesignStoreError, readDesignModel, readDesignModelShared, withDesignLock, writeDesignAtomic } from "./store"
import { exclusive, writesDone } from "./canvas-turn"
import { remember } from "./read-cache"
import type { DesignRole } from "./tool-definitions"
import type { DesignToolDeps } from "./tool-run"
import { findBrowser, type BrowserInstall } from "../chat-files/screenshot-tool"
import { canvasBrowser } from "./canvas-browser"
import { ReadyAnswer, runCanvasNative, shadowCanvasNative } from "./canvas-native"
import { nativeModeFor } from "../native"

export interface CanvasToolDeps extends DesignToolDeps {
  /** Whether the turn that asked was stopped by the owner; default: its run is cancelled. */
  stopped?: () => boolean
  /** Where pictures of `shot` are written; default: a folder of the system temp directory. */
  shotsDir?: string
  /** Finds a picture named by path; default: the files of this chat (its project and scratch folders). */
  locateImage?: LocateFile
  /** Where missing fonts are fetched from; null: never (the default under a test runner); default: Google Fonts. */
  fontEnv?: FontFetchEnv | null
  /** false: the canvas skill is not attached to the first answer of a chat (tests of other things). */
  skill?: boolean
  /** false: screens are drawn without a plan and without the UI kit (weak models with the short action set; tests of other things). */
  gates?: boolean
  /** The browser; `null` means there is none (tests); default: the screenshot tool's. */
  browser?: BrowserInstall | null
  /** Replaces the browser measurement (tests). */
  measure?: (board: Board, options: MeasureOptions) => Promise<BoardMeasure>
  /** Replaces the contact sheet picture (tests). */
  sheet?: (items: ReadonlyArray<{ png: Buffer; width: number; height: number; label: string }>, theme: "light" | "dark") => Promise<{ png: Buffer; width: number; height: number }>
  /** The independent reviewer with eyes: system + user text and pictures in, its answer out (default: Claude through `oneShotLlm`). */
  critic?: (input: { system: string; user: string; images: Array<{ data: string; mediaType: string }> }) => Promise<string>
}

interface Args { action: string; ops?: Call[]; dry?: boolean; [k: string]: unknown }
type Call = Record<string, unknown>

interface Problem { message: string; hint?: string; op?: number; line?: number }

const fail = (error: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ok: false, error, ...extra })
const rev8 = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 8)
/** The rev of a board as the agent sees it: the record of checks (`qa`) is not part of it, so a check never changes the rev. */
/** Fingerprints by content: the canonical text checks every node against its schema, and each call asks for every board with components. */
const boardRevs = new Map<string, string>()
const boardRev = (b: Board): string => {
  // where a board stands is not what it is: a page put in order does not make every agent read it again
  const { qa: _qa, x: _x, y: _y, section: _section, ...header } = b.header
  const key = createHash("sha1").update(JSON.stringify([header, b.nodes])).digest("base64")
  return remember(boardRevs, key, boardRevs.get(key) ?? rev8(serializeBoard({ ...b, header: { ...header, x: 0, y: 0 } })), 1000)
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const SCREEN_RE = /^screen:[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9.-]*$/
// i18n-ignore: agent-facing text and Russian kit defaults, not interface text
const PAGE_SCREENS = { id: "screens", name: "Экраны", dir: "screens" }
// i18n-ignore: agent-facing text and Russian kit defaults, not interface text
const PAGE_COMPONENTS = { id: UI_KIT_PAGE, name: "UI-кит", dir: "components" }
const MAX_SCENE_ANSWER = 7000
const DEVICES: Record<number, string> = { 390: "m390", 1200: "web1200" }

export { CANVAS_TURN_MS, exclusive, writesDone } from "./canvas-turn"

/** Ops that change no content of the canvas: at most they record on a board that it was looked at. */
const looksOnly = (c: Call): boolean => ["get", "tokens", "shot", "critic"].includes(String(c.action)) || (c.action === "check" && c.fix !== "safe")
/** Ops that draw pictures of boards, so their pictures can be taken side by side. */
const DRAWS = new Set(["shot", "check", "critic"])

const shotThemes = (c: Call): Array<"light" | "dark"> => (c.theme === "light" || c.theme === "dark" ? [c.theme] : ["light", "dark"])
const shotScale = (c: Call): number => Math.min(3, Math.max(1, num(c.scale) ?? 2))
/** The content a picture of a board shows: the board and the components it may take from. */
const lookedAt = (boards: readonly Board[], board: Board): string => [board, ...boards.filter((b) => b !== board && b.nodes.some((n) => n.type === "COMPONENT"))].map(boardRev).join(",")

/** Chats that have been handed the canvas skill (once per chat and per server run). */
const skillGiven = new Set<string>()

const claimKeyOf = (boardId: string): string => `screen:canvas/${boardId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "board"}`

/** The run this call belongs to, taken when the call arrives: after a stop the chat may already have another one. */
function runOf(context: ProjectToolContextLike): string | null {
  if (context.runId || !context.subChatId) return context.runId ?? null
  try { return getDatabase().select({ id: runs.id }).from(runs).where(and(eq(runs.subChatId, context.subChatId), eq(runs.status, "running"))).get()?.id ?? null } catch { return null }
}
/** The owner stopped the turn: what it left in the queue must neither draw nor write any more. */
function runCancelled(runId: string | null): boolean {
  if (!runId) return false
  try { return getDatabase().select({ status: runs.status }).from(runs).where(eq(runs.id, runId)).get()?.status === "cancelled" } catch { return false }
}
const STOPPED = "The owner stopped this turn: nothing was changed"

// ---------------------------------------------------------------------------------------------------------------------------------
export async function runCanvasTool(rawArgs: unknown, context: ProjectToolContextLike, role: DesignRole, deps: CanvasToolDeps = {}): Promise<Record<string, unknown>> {
  const answer = await runCanvasAnswer(rawArgs, context, role, deps)
  return answer instanceof ReadyAnswer ? JSON.parse(answer.text) as Record<string, unknown> : answer
}

/** `runCanvasTool` for the agent: an answer of `gora-core` that needs nothing more stays the text it came as. */
export async function runCanvasAnswer(rawArgs: unknown, context: ProjectToolContextLike, role: DesignRole, deps: CanvasToolDeps = {}): Promise<Record<string, unknown> | ReadyAnswer> {
  try {
    const lite = deps.short === true
    const parsed = z.object(canvasShapeFor(lite)).passthrough().safeParse(normalizeArgs(rawArgs))
    if (!parsed.success) return fail(parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "))
    const args = parsed.data as unknown as Args
    const info = (deps.resolveRoot ?? resolveChatInfo)(context.chatId)
    if (!info) return fail("This chat has no project, so there is no canvas")
    if (!isEnabledFor(info.projectId, deps)) return fail("The structure map is off for this project (the owner can turn it on in the project settings)")
    const allowed = canvasActionsFor(role, lite) as readonly string[]
    const calls: Call[] = args.action === "batch" ? (args.ops ?? []) : [args as unknown as Call]
    if (args.action === "batch" && !calls.length) return fail("batch needs ops: [{action, ...}]")
    const problems: Problem[] = []
    calls.forEach((c, i) => {
      const a = String(c.action ?? "")
      if (a === "batch") problems.push({ op: i, message: "batch cannot contain batch" })
      else if (!(allowed as readonly string[]).includes(a)) problems.push({ op: i, message: `Action "${a}" is not available to ${role === "task" ? "a task" : "an orchestrator"} agent${lite ? " (short action set)" : ""}`, hint: `available: ${allowed.join(", ")}` })
    })
    if (problems.length) return fail(`${problems.length} problem${problems.length > 1 ? "s" : ""}`, { errors: problems })
    const readOnly = calls.every((c) => ["get", "tokens"].includes(String(c.action)))
    const free = args.dry === true || calls.every(looksOnly)
    const runId = deps.stopped ? null : runOf(context)
    const stopped = deps.stopped ?? (() => runCancelled(runId))
    const here = (): Promise<Record<string, unknown>> => new Runner(args, calls, context, role, info, { ...deps, stopped }, args.action === "batch", free).run()
    // the test doubles of the pictures stand in for parts that run here
    const mode = deps.measure || deps.sheet ? "off" : nativeModeFor("canvas", "canvas_tool.run")
    const native = { args: rawArgs, context, role, info, runId, stopped, deps }
    const run = async (): Promise<Record<string, unknown> | ReadyAnswer> => {
      // `gora-core` asks whether the turn was stopped itself, at the same moments as the code here
      if (mode === "on") {
        const done = await runCanvasNative(native)
        if (done) return done
      }
      if (stopped()) return fail(STOPPED)
      const started = performance.now()
      const answer = await here()
      // never a call that writes
      if (mode === "shadow" && readOnly) void shadowCanvasNative(native, answer, performance.now() - started).catch(() => undefined)
      return answer
    }
    if (readOnly) return await run()
    if (!free) return await exclusive(info.root, run)
    await writesDone(info.root)
    return await run()
  } catch (error) {
    if (error instanceof DesignStoreError) return fail(error.message, { code: error.code })
    return fail(error instanceof Error ? error.message : String(error))
  }
}

/** Models send things in odd shapes: a stringified list, a number where a string goes. Fix what can be fixed without guessing. */
function normalizeArgs(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw
  const o = { ...(raw as Record<string, unknown>) }
  for (const k of ["items", "ops", "ids"]) if (typeof o[k] === "string") { try { const v = JSON.parse(o[k] as string); if (Array.isArray(v)) o[k] = v } catch { /* left for the validator to name */ } }
  if (typeof o.props === "string" && /^\s*\{/.test(o.props)) { try { o.props = JSON.parse(o.props) } catch { /* a string it stays */ } }
  if (typeof o.ids === "string") o.ids = [o.ids]
  if (typeof o.board === "number") o.board = String(o.board)
  return o
}

// ---------------------------------------------------------------------------------------------------------------------------------
// the working copy
// ---------------------------------------------------------------------------------------------------------------------------------
class Work {
  orig = new Map<string, Board | null>()
  touched = new Set<string>()
  deleted = new Set<string>()
  meta = { index: false, variables: false, components: false, styles: false }
  warnings: Array<{ message: string; hint?: string; line?: number; op?: number }> = []
  renamed: Record<string, string> = {}
  added: string[] = []
  used = new Set<string>()
  counters: Record<string, number> = {}
  addedScenes: string[] = []
  /** Boards whose record of checks changed (written, but no claim is needed: a check is not an edit). */
  qaDirty = new Set<string>()

  constructor(readonly doc: CanvasDocument) {
    for (const b of doc.boards) { this.used.add(b.header.id); for (const n of b.nodes) this.used.add(n.id) }
  }

  boardById(id: string): Board | undefined { return this.doc.boards.find((b) => b.header.id === id) }
  boardOfNode(id: string): Board | undefined {
    const v = id.startsWith("I") && id.includes(";") ? id.slice(1, id.indexOf(";")) : id
    return this.doc.boards.find((b) => b.nodes.some((n) => n.id === v))
  }
  /** A board by id, `#id`, root name, or screen key. */
  /** The width of the board being drawn: a screen key names both its boards, a link from a phone goes to the phone one. */
  near: number | null = null
  findBoard(ref: string | undefined): Board | undefined {
    if (!ref) return undefined
    if (this.near !== null) {
      const both = this.doc.boards.filter((b) => b.header.screen === ref && b.header.page !== "kit")
      if (both.length > 1) return both.sort((a, b) => Math.abs((a.nodes[0]?.w ?? 0) - this.near!) - Math.abs((b.nodes[0]?.w ?? 0) - this.near!))[0]
    }
    const r = ref.replace(/^#/, "").replace(/^board:/, "")
    const user = this.doc.boards.filter((b) => b.header.page !== "kit")
    return this.doc.boards.find((b) => b.header.id === r) ?? user.find((b) => b.header.screen === ref) ?? user.find((b) => b.header.name.toLowerCase() === r.toLowerCase()) ?? user.find((b) => b.header.name.toLowerCase().includes(r.toLowerCase()) && r.length >= 3)
  }
  nodeOf(id: string): { board: Board; node: CanvasNode } | null {
    const board = this.boardOfNode(id)
    const node = board?.nodes.find((n) => n.id === id)
    return board && node ? { board, node } : null
  }
  replace(board: Board): void {
    if (!this.orig.has(board.header.id)) this.orig.set(board.header.id, this.doc.boards.find((b) => b.header.id === board.header.id) ?? null)
    const i = this.doc.boards.findIndex((b) => b.header.id === board.header.id)
    if (i >= 0) this.doc.boards[i] = board
    else { this.doc.boards.push(board); this.used.add(board.header.id) }
    this.touched.add(board.header.id)
  }
  /** Put a board with a new record of checks in place, without counting it as edited. */
  setQa(board: Board): void {
    const i = this.doc.boards.findIndex((b) => b.header.id === board.header.id)
    if (i < 0) return
    this.doc.boards[i] = board
    if (!this.touched.has(board.header.id)) this.qaDirty.add(board.header.id)
  }
  addBoard(board: Board): void {
    if (!this.orig.has(board.header.id)) this.orig.set(board.header.id, null)
    this.doc.boards.push(board)
    this.touched.add(board.header.id)
    for (const n of board.nodes) this.used.add(n.id)
  }
  removeBoard(id: string): void {
    if (!this.orig.has(id)) this.orig.set(id, this.boardById(id) ?? null)
    this.doc.boards.splice(this.doc.boards.findIndex((b) => b.header.id === id), 1)
    this.deleted.add(id)
    this.touched.delete(id)
  }
  newId(prefix: string): string {
    let id: string
    do { this.counters[prefix] = (this.counters[prefix] ?? 0) + 1; id = `${prefix}${this.counters[prefix]}` } while (this.used.has(id))
    this.used.add(id)
    return id
  }
  claimId(id: string): string {
    let r = id, k = 2
    while (this.used.has(r)) r = `${id}-${k++}`
    this.used.add(r)
    return r
  }
  tokenNames(): string[] { return [...new Set([...this.doc.variables.collections, ...defaultVariables().collections].flatMap((c) => c.variables.filter((v) => v.type === "COLOR").map((v) => v.name)))] }
  /** A component of the document by name or id. */
  lookup(): CompLookup & { nameOf(id: string): string | null; childName(c: string, k: string): string | null } {
    const comps = (): CanvasNode[] => this.doc.boards.flatMap((b) => b.nodes.filter((n) => n.type === "COMPONENT" || n.type === "COMPONENT_SET"))
    const kidsOf = (id: string): Map<string, { id: string; type: string }> => {
      const b = this.boardOfNode(id)
      const out = new Map<string, { id: string; type: string }>()
      if (b) for (const n of subtreeOf(b.nodes, id).slice(1)) if (!out.has(n.name.toLowerCase())) out.set(n.name.toLowerCase(), { id: n.id, type: n.type })
      return out
    }
    return {
      find: (ref) => {
        const l = ref.toLowerCase()
        const n = comps().find((c) => c.id === ref) ?? comps().find((c) => c.name.toLowerCase() === l)
        return n ? { id: n.id, name: n.name, kids: kidsOf(n.id) } : null
      },
      nameOf: (id) => this.doc.components[id]?.name ?? comps().find((c) => c.id === id)?.name ?? null,
      childName: (c, k) => { const b = this.boardOfNode(c); return b?.nodes.find((n) => n.id === k)?.name ?? null },
    }
  }
  expandCtx(): ExpandCtx {
    const lk = this.lookup()
    return {
      newId: (p) => this.newId(p),
      claimId: (id) => this.claimId(id),
      boardRef: (ref) => { const b = this.findBoard(ref); return b ? { id: b.header.id, ...(b.header.screen ? { screen: b.header.screen } : {}) } : null },
      boardRefOf: (id) => { const b = this.boardById(id); return b ? (b.header.screen ?? `board:${b.header.id}`) : null },
      vars: this.tokenNames(),
      scales: scalesOf(this.doc.variables),
      comp: makeCompHook(lk),
    }
  }
  compactCtx(lossless = false): CompactCtx {
    const lk = this.lookup()
    const e = this.expandCtx()
    return { boardRef: e.boardRef, boardRefOf: e.boardRefOf, comp: e.comp, compPrint: makeCompPrint(lk), lossless }
  }
  warn(message: string, extra: { hint?: string; line?: number; op?: number } = {}): void { this.warnings.push({ message, ...extra }) }
}

// ---------------------------------------------------------------------------------------------------------------------------------
class Runner {
  work!: Work
  problems: Problem[] = []
  shots: Array<Record<string, unknown>> = []
  checks: Array<Record<string, unknown>> = []
  reads: Record<string, unknown> = {}
  fixedNotes: string[] = []
  claimsNeeded = new Set<string>()
  op = 0

  constructor(readonly args: Args, readonly calls: Call[], readonly context: ProjectToolContextLike, readonly role: DesignRole, readonly info: ChatRootInfo, readonly deps: CanvasToolDeps, readonly batch: boolean, readonly free = false) {}

  private plan: DesignPlan | null = null
  private planChanged = false
  private get gated(): boolean { return this.deps.gates !== false && this.deps.short !== true }
  private now(): number { return (this.deps.now ?? Date.now)() }
  private base: string | undefined
  private baseSeen = new Set<string>()
  private err(message: string, hint?: string, line?: number): void { this.problems.push({ message, ...(hint ? { hint } : {}), ...(line !== undefined ? { line } : {}), ...(this.batch ? { op: this.op } : {}) }) }
  private wl(message: string, hint?: string, line?: number): void { this.work.warn(message, { ...(hint ? { hint } : {}), ...(line !== undefined ? { line } : {}), ...(this.batch ? { op: this.op } : {}) }) }

  async run(): Promise<Record<string, unknown>> {
    if (!this.deps.locateImage) this.chatFiles = await import("../chat-files").then((m) => m.getChatFiles()).catch(() => null)
    const loaded = await readCanvas(this.info.root)
    const brandStale = await this.applyBrand(loaded.doc)
    this.work = new Work(loaded.doc)
    this.plan = await readPlan(this.info.root)
    const dry = this.args.dry === true
    for (let i = 0; i < this.calls.length; i++) {
      if (this.deps.stopped?.()) return fail(STOPPED)
      this.op = i
      const c = this.calls[i]!
      this.base = typeof c.base === "string" ? c.base : undefined
      this.baseSeen.clear()
      if (!DRAWS.has(String(c.action))) this.drawn.clear()
      else if (!DRAWS.has(String(this.calls[i - 1]?.action))) this.drawAhead(i)
      try { await this.dispatch(String(c.action) as CanvasAction, c); if (this.problems.length === 0) await this.storeImages() } catch (e) { this.err(e instanceof Error ? e.message : String(e)) }
      if (this.problems.length >= 40) { this.err("more than 40 problems: stopping here"); break }
    }
    const w = this.work
    const writes = w.touched.size > 0 || w.deleted.size > 0 || w.meta.index || w.meta.variables || w.meta.components || w.meta.styles || this.planChanged
    // the brand set before the canvas existed (or changed past it) goes down with the first write
    if (writes && brandStale) w.meta.variables = true
    if (writes && !this.problems.length) this.rehomeKit()
    if (writes && !this.problems.length) { this.guard(); this.demoteEdited() }
    // the pictures that did come out stay on record: nothing else of such a call could be lost
    if (this.problems.length) { if (this.free) await this.commitRecords(); return this.failure() }
    await this.kitSheet()
    if (this.deps.stopped?.()) return fail(STOPPED)
    if (this.free) await this.commitRecords()
    else if ((writes || w.qaDirty.size) && !dry) {
      await this.commit()
      if (w.touched.size || w.deleted.size) await this.syncScreens()
    }
    return this.answer(dry, writes)
  }

  /** The collection `Brand` of `brand.json` on the working copy of the canvas; true when what is on disk differs from it. */
  private async applyBrand(doc: CanvasDocument): Promise<boolean> {
    try {
      const brand = (await readDesignModelShared(this.info.root)).brand
      if (!brand) return false
      const next = applyBrandToVariables(doc.variables, brand as never)
      if (serializeVariables(next) === serializeVariables(doc.variables)) return false
      doc.variables = next
      return true
    } catch { return false }
  }

  /** Transitions, bindings and new screens go into the screen files of «Схема» at once. The boards are already written: a failure here is a warning. */
  private async syncScreens(): Promise<void> {
    const w = this.work
    if (![...w.doc.boards, ...w.orig.values()].some((b) => b?.header.screen)) return
    const mine = new Set([...w.touched, ...w.deleted].flatMap((id) => [w.boardById(id)?.header.screen, w.orig.get(id)?.header.screen]).filter((s): s is string => !!s))
    try {
      // all screens for the orchestrator (a link resolves when its target appears); a task agent holds only its own and creates none
      const done = await syncCanvasScreens(this.info.root, { journeys: false, ...(this.role === "task" ? { only: mine, create: new Set<string>() } : { create: mine }) })
      if (done.screens.length) this.reads.screensSynced = done.screens
    } catch (e) {
      this.wl(`the boards are saved, but the screen files were not updated: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private imageRefs = new Map<string, string>()
  /** What this call saw of each board it records on, so a call without a turn writes the record on the board as it is now. */
  private records: Array<{ id: string; seen: string; add: (board: Board) => Board }> = []
  private record(board: Board, add: (board: Board) => Board): Board {
    const now = this.work.boardById(board.header.id) ?? board
    const next = add(now)
    this.records.push({ id: now.header.id, seen: lookedAt(this.work.doc.boards, now), add })
    this.work.setQa(next)
    return next
  }

  private async commitRecords(): Promise<void> {
    if (!this.records.length) return
    const { root } = this.info
    await exclusive(root, async () => {
      const fresh = new Work((await readCanvas(root)).doc)
      for (const r of this.records) {
        const board = fresh.boardById(r.id)
        // edited meanwhile: the record would be about a board that is gone
        if (board && lookedAt(fresh.doc.boards, board) === r.seen) fresh.setQa(r.add(board))
      }
      for (const id of fresh.qaDirty) {
        const board = fresh.boardById(id)
        if (board) await writeParsedBoard(root, fresh.doc.index.pages.find((p) => p.id === board.header.page)?.dir ?? board.header.page, board)
      }
    })
  }

  private storedImages: Array<{ from: string; ref: string }> = []
  /** The pictures the touched boards name by path (`fill=img:photos/hero.png/cover`) go into the canvas; an answer names each once. */
  private async storeImages(): Promise<void> {
    if (this.args.dry === true || (this.role === "task" && this.info.root === this.info.projectPath)) return
    const locate = this.deps.locateImage ?? ((path: string) => this.locateChatFile(path))
    for (const id of this.work.touched) {
      const board = this.work.doc.boards.find((b) => b.header.id === id)
      if (!board) continue
      const r = await importBoardImages(this.info.root, board, { locate }, this.imageRefs)
      for (const e of r.errors) this.err(`picture ${e.ref} on ${e.node}: ${e.message}`, "img:<path of a file in this project, or as generate_image saved it>/cover")
      this.storedImages.push(...r.stored)
      if (r.board !== board) this.work.replace(r.board)
    }
  }
  private chatFiles: { locate: (chatId: string, path: string) => { ok: true; real: string } | { ok: false; message: string } } | null = null
  private locateChatFile(path: string): { ok: true; real: string } | { ok: false; message: string } {
    return this.chatFiles ? this.chatFiles.locate(this.context.chatId, path) : { ok: false, message: "files are not available here" }
  }

  private failure(): Record<string, unknown> {
    const taken = this.free && this.shots.length > 0
    return fail(`${this.problems.length} problem${this.problems.length > 1 ? "s" : ""}: ${taken ? "the other pictures were taken, see shots" : "nothing was changed"}${this.problems.length > 1 ? "; fix them all and call again" : ""}`, {
      ...(taken ? { shots: this.shots } : {}),
      errors: this.problems, ...(this.work.warnings.length ? { warnings: this.work.warnings.slice(0, 20) } : {}),
    })
  }

  /**
   * A board on review that was edited so that its record no longer holds goes back to draft (the gate is not a one-time pass), and so
   * does an approved one whose nodes changed: the owner approved the board as it was.
   */
  private demoteEdited(): void {
    const w = this.work
    for (const id of w.touched) {
      const b = w.doc.boards.find((x) => x.header.id === id)
      const was = w.orig.get(id)
      if (b && b.header.status === "approved" && was && nodesRev(was.nodes) !== nodesRev(b.nodes)) {
        w.doc.boards[w.doc.boards.indexOf(b)] = { ...b, header: { ...b.header, status: "draft" } }
        this.wl(`board ${b.header.name} (${id}) is no longer approved: you changed what the owner approved, so it is a draft again`, "tell the owner what changed; check, shot (both themes), then set {board, status:review}")
        continue
      }
      if (!b || b.header.status !== "review" || reviewGate(b).ok) continue
      w.doc.boards[w.doc.boards.indexOf(b)] = { ...b, header: { ...b.header, status: "draft" } }
      this.wl(`board ${b.header.name} (${id}) went back from review to draft: it was edited after its checks`, "check, shot (both themes), then set {board, status:review}")
    }
  }

  /** Components drawn among the screens move to the page of the UI kit, so the owner finds them in one place. */
  private rehomeKit(): void {
    const w = this.work
    for (const id of [...w.touched]) {
      const b = w.boardById(id)
      if (!b || b.header.page === UI_KIT_PAGE || !isUiKitBoard(b)) continue
      w.replace({ ...b, header: { ...b.header, page: this.pageFor("component") } })
    }
  }

  // ---- plan ----
  private planCall(c: Call): void {
    if (c.plan === undefined && c.props === undefined) { this.reads.plan = this.plan ?? { none: true, write: PLAN_TEMPLATE }; return }
    const { plan, problems } = mergePlan(c.plan ?? c.props, this.plan)
    if (problems.length) { for (const p of problems) this.err(`plan: ${p}`); this.problems[this.problems.length - 1]!.hint = PLAN_TEMPLATE; return }
    this.plan = plan
    this.planChanged = true
    this.reads.plan = { saved: true, people: plan.people.map((p) => p.who), places: plan.places, screens: plan.screens.map((s) => `${s.name || s.screen}: ${s.blocks.length} blocks`), sizes: plan.sizes }
  }

  /** A new screen is drawn for somebody: the plan has to know it. */
  private planned(screen: string | undefined, name: string, line?: number): void {
    if (!this.gated) return
    if (!this.plan) this.err(`draw: before the first screen say who it is for: there is no plan of this product yet`, PLAN_TEMPLATE, line)
    else if (!planOf(this.plan, { ...(screen ? { screen } : {}), name })) this.err(`draw: the plan says nothing about ${screen ?? name}`, `one of its screens (${this.plan.screens.map((s) => `${s.name || "?"} screen=${s.screen}`).join(", ") || "none yet"}), or add it: plan {plan:{screens:[{screen, name, seconds5, action, blocks:[{name, why}], cut}]}}`, line)
  }

  /** What was just put on a screen comes from the UI kit, and somebody looked at it there. */
  private fromKit(board: Board, fresh: readonly CanvasNode[]): void {
    if (!this.gated || isUiKitBoard(board)) return
    const raw = rawElements(board, fresh)
    if (raw.length) this.err(`draw: ${raw.length} element${raw.length > 1 ? "s are" : " is"} drawn by hand on the screen ${board.header.name}: ${raw.slice(0, 12).map((r) => `${r.name} (${r.id}, ${r.why})`).join(", ")}`, "an element is born in the UI kit: draw {scene:\"component #Card Карточка w=360 col pad=m ..\"} (a ready kit element such as comp Button is fine as it is), shot {board:Карточка} and look at it beside the others and the brand, then on the screen: comp Карточка \"..\"") // i18n-ignore: agent-facing text
    for (const u of unseenComponents(this.work.doc.boards, fresh, isKitId, nodesRev)) this.err(`draw: nobody has looked at the component ${u.name} (${u.id}) as it is now`, `shot {board:"${u.board.header.id}"} in both themes: is it beautiful, does it fit the brand and the rest of the UI kit? Fix it there, then place it`)
  }

  /** Everything that stands between this board and the owner's eyes. */
  private gate(board: Board): { ok: boolean; reasons: string[] } {
    const base = reviewGate(board)
    if (!this.gated || isUiKitBoard(board)) return base
    const reasons = [...base.reasons, ...planGate(board, this.userBoards(), this.plan, qaRev(board))]
    const used = new Set(board.nodes.map((n) => (n.type === "INSTANCE" ? n.componentId : undefined)).filter((x): x is string => !!x && !isKitId(x)))
    const kit = this.userBoards().filter((b) => isUiKitBoard(b) && b.nodes.some((n) => used.has(n.id)))
    const unjudged = kit.filter((b) => { const revs = componentRevs(b, nodesRev); return Object.keys(revs).some((id) => used.has(id) && b.header.qa?.comps?.critic?.[id] !== revs[id]) })
    if (unjudged.length) reasons.push(`the UI kit it is built from has not been judged as it is now (${unjudged.slice(0, 6).map((b) => b.header.name).join(", ")}): critic {board:"${unjudged[0]!.header.id}"} judges the whole kit`)
    const bad = kit.find((b) => (b.header.qa?.critic?.blockers ?? 0) > 0 && b.header.qa?.critic?.rev === qaRev(b))
    if (bad) reasons.push(`the UI kit has a blocker (${bad.header.name}): ${bad.header.qa!.critic!.summary.slice(0, 200)}`)
    return { ok: reasons.length === 0, reasons }
  }

  // ---- permissions ----
  private guard(): void {
    const w = this.work
    const me = this.context.chatId
    if (this.role === "task" && this.info.root === this.info.projectPath) { this.err("This chat has no working copy of its own, so a task agent cannot write the canvas here"); return }
    for (const id of [...w.touched, ...w.deleted]) {
      const b = w.doc.boards.find((x) => x.header.id === id) ?? w.orig.get(id)
      if (!b || b.header.page === "kit") continue
      if (b.header.page === "v1") { this.err(`Board ${b.header.name} is a v1 frame (read only)`); continue }
      let held: ReturnType<typeof claimToWrite>
      try {
        held = claimToWrite(this.info.projectId, claimKeyOf(id), this.now(), this.deps.sqlite)
      } catch {
        // the orchestrator writes any board nobody is known to hold; a task agent only when it is known
        if (this.role === "task") { this.err(`Board ${b.header.name} (${id}) is not written: the claims of other agents cannot be read right now`, "try again in a moment"); continue }
      }
      if (held && held.by !== me) this.err(`Board ${b.header.name} (${id}) is claimed by another agent until ${new Date(held.expiresAt).toISOString()}`, "draw another board, or ask the orchestrator")
      else this.claimsNeeded.add(id)
    }
  }

  // ---- write ----
  private async commit(): Promise<void> {
    const w = this.work
    const root = this.info.root
    const pageDirOf = (page: string): string => w.doc.index.pages.find((p) => p.id === page)?.dir ?? page
    // metadata first (a board needs its page in the index)
    if (w.meta.index) await withDesignLock(root, () => writeDesignAtomic(root, `${CANVAS_DIR}/index.json`, serializeIndex(w.doc.index), CANVAS_LIMITS.metaBytes))
    if (w.meta.variables) await withDesignLock(root, () => writeDesignAtomic(root, `${CANVAS_DIR}/variables.json`, serializeVariables(w.doc.variables), CANVAS_LIMITS.metaBytes))
    if (w.meta.components) await withDesignLock(root, () => writeDesignAtomic(root, `${CANVAS_DIR}/components.json`, serializeRecord(w.doc.components), CANVAS_LIMITS.metaBytes))
    if (w.meta.styles) await withDesignLock(root, () => writeDesignAtomic(root, `${CANVAS_DIR}/styles.json`, serializeRecord(w.doc.styles), CANVAS_LIMITS.metaBytes))
    if (this.planChanged) await withDesignLock(root, () => writeDesignAtomic(root, `${CANVAS_DIR}/plan.json`, `${JSON.stringify(this.plan, null, 2)}\n`, CANVAS_LIMITS.metaBytes))
    for (const id of w.touched) {
      const b = w.doc.boards.find((x) => x.header.id === id)
      if (!b) continue
      await writeParsedBoard(root, pageDirOf(b.header.page), b)
      const was = w.orig.get(id)
      if (was && was.header.page !== b.header.page) await deleteCanvasBoard(root, pageDirOf(was.header.page), was.header)
    }
    for (const id of w.qaDirty) {
      if (w.touched.has(id) || w.deleted.has(id)) continue
      const b = w.doc.boards.find((x) => x.header.id === id)
      if (b) await writeParsedBoard(root, pageDirOf(b.header.page), b)
    }
    for (const id of w.deleted) {
      const old = w.orig.get(id)
      if (old) await deleteCanvasBoard(root, pageDirOf(old.header.page), old.header)
    }
    if (this.role === "task" && this.claimsNeeded.size) claimScreens(this.info.projectId, this.context.chatId, [...this.claimsNeeded].map(claimKeyOf), undefined, this.now(), this.deps.sqlite)
  }

  // ---- the answer ----
  private answer(dry: boolean, wrote: boolean): Record<string, unknown> {
    const w = this.work
    const out: Record<string, unknown> = { ok: true }
    if (dry) out.dry = true
    else if (wrote) out.applied = true
    const boards: Array<Record<string, unknown>> = []
    for (const id of w.touched) {
      const b = w.doc.boards.find((x) => x.header.id === id)
      if (!b || b.header.page === "kit") continue
      boards.push({ id, name: b.header.name, ...(b.header.screen ? { screen: b.header.screen } : {}), size: `${b.nodes[0]?.w ?? "?"}x${b.nodes[0]?.h ?? "?"}`, nodes: b.nodes.length, rev: boardRev(b), ...(w.orig.get(id) === null ? { created: true } : {}) })
    }
    if (boards.length) out.boards = boards
    if (w.deleted.size) out.removedBoards = [...w.deleted]
    if (w.addedScenes.length) {
      const text = w.addedScenes.join("\n")
      out.added = text.length > MAX_SCENE_ANSWER ? `${text.slice(0, MAX_SCENE_ANSWER)}\n... (${text.split("\n").length} lines in all; get shows the rest)` : text
    }
    const changes = this.changeLines()
    if (changes.length) out.changed = changes.slice(0, 80)
    if (this.storedImages.length) out.images = this.storedImages
    if (Object.keys(w.renamed).length) out.renamedIds = w.renamed
    if (w.warnings.length) out.warnings = w.warnings.slice(0, 30)
    if (w.meta.index && w.touched.size === 0 && !w.deleted.size) out.note = "pages changed"
    if (!dry && wrote) {
      // the cheap checks (no layout) on what was touched: tokens, contrast, links, icons
      const issues: Issue[] = []
      for (const id of w.touched) {
        const b = w.doc.boards.find((x) => x.header.id === id)
        if (!b || b.header.page === "kit") continue
        issues.push(...checkBoard({ board: b, doc: w.doc }).filter((i) => i.rule !== "size" && i.rule !== "font"))
      }
      if (issues.length) out.issues = issues.slice(0, 8).map(issueView)
      out.next = [...w.touched].some((id) => { const b = w.boardById(id); return b !== undefined && b.header.page !== "kit" && isUiKitBoard(b) }) ? "shot {board}: is the element beautiful, does it fit the brand and the rest of the UI kit (they come in the second picture)? Only then place it on a screen" : "shot {board} to look at it, check {board} for layout problems"
    }
    if (this.shots.length) out.shots = this.shots
    if (this.checks.length) out.checks = this.checks
    Object.assign(out, this.reads)
    // the skill «Макеты на холсте» comes once per chat with the first answer, so a design agent that never asked for it still gets it
    if (out.skill === undefined && !skillGiven.has(this.context.chatId) && this.deps.skill !== false) { out.skill = CANVAS_SKILL; skillGiven.add(this.context.chatId); if (skillGiven.size > 2000) skillGiven.delete(skillGiven.values().next().value as string) }
    return out
  }

  /** Per touched board: what changed in nodes that existed before (field names), and what was removed. */
  private changeLines(): string[] {
    const w = this.work
    const lines: string[] = []
    for (const id of [...w.touched, ...w.deleted]) {
      const before = w.orig.get(id)
      const after = w.doc.boards.find((b) => b.header.id === id)
      if (!before) continue
      if (!after) { lines.push(`- board ${before.header.name} (${id}) deleted`); continue }
      const was = new Map(before.nodes.map((n) => [n.id, n] as const))
      const now = new Set(after.nodes.map((n) => n.id))
      for (const n of after.nodes) {
        const o = was.get(n.id)
        if (!o) continue
        const a = n as unknown as Record<string, unknown>, bb = o as unknown as Record<string, unknown>
        const fields = Object.keys({ ...a, ...bb }).filter((k) => !same(a[k], bb[k]))
        if (fields.length) lines.push(`~ ${n.id} ${n.name}: ${fields.join(", ")}`)
      }
      for (const o of before.nodes) if (!now.has(o.id)) lines.push(`- ${o.id} ${o.name}`)
    }
    return lines
  }

  // ---- dispatch ----
  private async dispatch(action: CanvasAction, c: Call): Promise<void> {
    switch (action) {
      case "plan": return this.planCall(c)
      case "draw": return this.draw(c)
      case "set": return this.set(c)
      case "move": return this.move(c)
      case "delete": return this.del(c)
      case "dup": return this.dup(c)
      case "align": return this.align(c, false)
      case "distribute": return this.align(c, true)
      case "fit": return this.fit(c)
      case "component": return this.component(c)
      case "inst": return this.inst(c)
      case "style": return this.style(c)
      case "var": return this.variable(c)
      case "link": return this.link(c)
      case "bind": return this.bind(c)
      case "get": return this.get(c)
      case "tokens": return this.tokens()
      case "check": return this.check(c)
      case "shot": return this.shot(c)
      case "critic": return this.critic(c)
      case "claim": return this.claim(c, true)
      case "release": return this.claim(c, false)
      default: this.err(`Unknown action "${String(action)}"`)
    }
  }

  // ---- targets ----
  private idsOf(c: Call): string[] {
    const out: string[] = []
    if (typeof c.id === "string") out.push(c.id)
    if (Array.isArray(c.ids)) out.push(...c.ids.map(String))
    if (typeof c.from === "string" && c.action !== "link") out.push(c.from)
    if (typeof c.sel === "string") out.push(...this.select(c.sel, typeof c.board === "string" ? c.board : undefined).map((n) => n.id))
    return [...new Set(out)]
  }

  /** Selector words, AND-ed: `#id` `.name` `type:TEXT` `role:button` `in:id` `text:part` `board:ref`. */
  private select(sel: string, boardRef?: string): CanvasNode[] {
    const w = this.work
    const words = sel.trim().split(/\s+/).filter(Boolean)
    let pool: CanvasNode[] = []
    let scope = boardRef ? w.findBoard(boardRef) : undefined
    for (const t of words) if (/^board:/.test(t)) scope = w.findBoard(t.slice(6)) ?? scope
    const boards = scope ? [scope] : w.doc.boards.filter((b) => b.header.page !== "kit")
    pool = boards.flatMap((b) => b.nodes)
    for (const t of words) {
      if (/^board:/.test(t)) continue
      let m: RegExpExecArray | null
      if ((m = /^#(.+)$/.exec(t))) pool = pool.filter((n) => n.id === m![1])
      else if ((m = /^\.(.+)$/.exec(t))) pool = pool.filter((n) => n.name.toLowerCase() === m![1]!.toLowerCase())
      else if ((m = /^type:(.+)$/i.exec(t))) { const ty = m[1]!.toUpperCase(); pool = pool.filter((n) => n.type === ty || n.type.startsWith(ty)) }
      else if ((m = /^role:(.+)$/i.exec(t))) pool = pool.filter((n) => n.gora?.role === m![1])
      // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
      else if ((m = /^(?:in|в):(.+)$/i.exec(t))) { const sub = new Set(w.doc.boards.flatMap((b) => subtreeOf(b.nodes, m![1]!)).map((n) => n.id)); sub.delete(m[1]!); pool = pool.filter((n) => sub.has(n.id)) }
      else if ((m = /^text:(.+)$/i.exec(t))) pool = pool.filter((n) => n.type === "TEXT" && (n.characters ?? "").toLowerCase().includes(m![1]!.toLowerCase()))
      else { this.err(`selector word "${t}" is not known`, "#id .name type:TEXT role:button in:id text:part board:ref"); return [] }
    }
    return pool
  }

  private targets(c: Call, what: string): Array<{ board: Board; node: CanvasNode; virtualId?: string }> {
    const ids = this.idsOf(c)
    if (!ids.length) { this.err(`${what}: give id, ids or sel`); return [] }
    const out: Array<{ board: Board; node: CanvasNode; virtualId?: string }> = []
    for (const id of ids) {
      const hit = this.work.nodeOf(id)
      if (hit) { this.baseOf(hit.board); out.push(hit); continue }
      // a child of an instance: its id is I<instance>;<id>
      const vb = id.startsWith("I") && id.includes(";") ? this.work.nodeOf(id.slice(1, id.indexOf(";"))) : null
      if (vb) { out.push({ board: vb.board, node: vb.node, virtualId: id }); continue }
      const near = suggestToken(id, [...this.work.used])
      this.err(`${what}: no node ${id}`, near ? `did you mean ${near}?` : "get {board} lists the ids")
    }
    return out
  }

  private parentInfo(board: Board, node: CanvasNode): SceneParent | null {
    const p = node.p !== undefined ? board.nodes.find((n) => n.id === node.p) : undefined
    return p ? parentOf(p) : null
  }

  // ---- draw ----
  private rootWords(text: string): string {
    // a top-level line without a size is a phone screen
    return text.split("\n").map((l) => {
      if (!/^\S/.test(l) || l.trim().startsWith("//")) return l
      const toks = tokenizeLine(l)
      const hasSize = toks.some((t) => (t.kind === "word" && /^\d*\.?\d+(px)?[x×]\d*\.?\d+(px)?$/.test(t.text)))
      const hasW = hasSize || toks.some((t) => t.kind === "kv" && /^(w|width)$/i.test(t.key!))
      const hasH = hasSize || toks.some((t) => t.kind === "kv" && /^(h|height)$/i.test(t.key!))
      // an element of the UI kit is as high as its content, not as a phone
      if (/^component\b/i.test(l)) return `${l}${hasW ? "" : " w=360"}`
      return `${l}${hasW ? "" : " w=390"}${hasH ? "" : " h=844"}`
    }).join("\n")
  }

  private pageFor(kind: "screen" | "component"): string {
    const w = this.work
    const want = kind === "screen" ? PAGE_SCREENS : PAGE_COMPONENTS
    const existing = kind === "screen" ? w.doc.index.pages.find((p) => p.id !== "kit" && p.id !== "v1" && p.id !== "components") : w.doc.index.pages.find((p) => p.id === "components")
    if (existing) return existing.id
    w.doc.index.pages.push({ ...want })
    w.meta.index = true
    return want.id
  }

  private draw(c: Call): void {
    const w = this.work
    const scene = typeof c.scene === "string" ? c.scene : null
    // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
    if (!scene || !scene.trim()) { this.err("draw needs scene: one line per node, like: frame #login Вход 390x844 col pad=16", "text \"Привет\" / row gap=8 / comp Button label=\"Вперёд\""); return }
    const intoId = typeof c.into === "string" ? c.into : undefined
    let boardRef = typeof c.board === "string" ? c.board : undefined
    if (typeof c.base === "string" && boardRef) this.checkBase(boardRef, c.base)
    let parent: { board: Board; node: CanvasNode } | null = null
    if (intoId) {
      parent = w.nodeOf(intoId)
      if (parent) this.baseOf(parent.board)
      if (!parent) { this.err(`draw: no node ${intoId} to draw into`, "into = the id of a node; get {board} lists them"); return }
    } else if (boardRef) {
      const b = w.findBoard(boardRef)
      if (b) parent = { board: b, node: b.nodes[0]! }
    }
    const ctx = w.expandCtx()
    w.near = parent ? (parent.board.nodes[0]?.w ?? null) : (num(/(?:^|\s)(\d{3,4})[x×]\d/.exec(scene.split("\n")[0]!)?.[1]) ?? 390)
    if (!parent) {
      // new board(s): every top-level line is a screen
      const text = this.rootWords(scene)
      const tree = parseSceneTree(text)
      const res = expandScene(text, ctx)
      this.collect(res.errors, res.warnings)
      this.noteRenames(res.idMap)
      const roots = res.nodes.filter((n) => n.p === undefined)
      if (!roots.length && !res.errors.length) { this.err("draw: the scene has no lines"); return }
      const byRoot = new Map<string, CanvasNode[]>()
      let cur: string | null = null
      for (const n of res.nodes) { if (n.p === undefined) { cur = n.id; byRoot.set(cur, [n]) } else if (cur) byRoot.get(cur)!.push(n) }
      let ri = 0
      for (const rootNode of roots) {
        const rs = tree[ri++]
        const nodes = byRoot.get(rootNode.id)!
        // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
        if (!["FRAME", "COMPONENT", "SECTION", "COMPONENT_SET"].includes(rootNode.type)) { this.err(`draw: a new board starts with a frame line, got ${rootNode.type.toLowerCase()} ${rootNode.name}`, "wrap it: frame Экран 390x844 col / then your lines indented", rs?.no); continue }
        const kvs = new Map((rs?.toks ?? []).filter((t) => t.kind === "kv").map((t) => [t.key!.toLowerCase(), t.text] as const))
        const screen = kvs.get("screen")
        if (screen && !SCREEN_RE.test(screen)) this.wl(`screen=${screen} is not a screen key like screen:web/login: not set`, undefined, rs?.no)
        const isComp = rootNode.type === "COMPONENT" || rootNode.type === "COMPONENT_SET"
        const kitBoard = isComp || (!(screen && SCREEN_RE.test(screen)) && nodes.some((n) => n.type === "COMPONENT"))
        const page = this.pageFor(kitBoard ? "component" : "screen")
        if (!kitBoard) this.planned(screen, rootNode.name, rs?.no)
        const finalRoot: CanvasNode = { ...rootNode, ...(rootNode.type === "FRAME" && rootNode.clipsContent === undefined ? { clipsContent: true } : {}), ...(rootNode.type === "FRAME" && !rootNode.fills ? { fills: [{ type: "SOLID", color: "$bg" }] } : {}) } as CanvasNode
        nodes[0] = finalRoot
        const spot = (b: Board): SectionBoard => ({ id: b.header.id, name: b.header.name, x: b.header.x, y: b.header.y, w: b.nodes[0]?.w ?? 0, h: b.nodes[0]?.h ?? 0, section: b.header.section, screen: b.header.screen })
        const pageBoards = w.doc.boards.filter((b) => b.header.page === page)
        const dev = kvs.get("dev") ?? (!isComp ? DEVICES[Math.round(finalRoot.w ?? 0)] : undefined)
        const wanted = kvs.get("section")?.trim().slice(0, 120)
        const fresh: Board = { header: { id: finalRoot.id, name: finalRoot.name, page, x: 0, y: 0, ...(screen && SCREEN_RE.test(screen) ? { screen } : {}), ...(dev ? { dev } : {}), status: "draft" }, nodes }
        // the UI kit is laid out by the editor; a screen joins the section of its other size
        const at = kitBoard ? { x: pageBoards.reduce((m, b) => Math.max(m, b.header.x + (b.nodes[0]?.w ?? 0) + 80), 0), y: 0, section: undefined, moves: [] } : placeNewBoard(pageBoards.map(spot), { ...spot(fresh), ...(wanted ? { section: wanted } : {}) })
        const board: Board = { ...fresh, header: { ...fresh.header, x: at.x, y: at.y, ...(at.section ? { section: at.section } : {}) } }
        const phone = (n: CanvasNode | undefined): boolean => (n?.w ?? 0) < 700
        if (screen && SCREEN_RE.test(screen) && w.doc.boards.some((b) => b.header.screen === screen && phone(b.nodes[0]) === phone(finalRoot))) { this.err(`draw: the screen ${screen} already has a board of this size`, "a redraw replaces it: batch [{action:delete, board:..}, {action:draw, ..}]; or draw into it (board=...); a state of the screen takes no screen= key", rs?.no); continue }
        if (nodes.length > CANVAS_LIMITS.nodes) { this.err(`draw: more than ${CANVAS_LIMITS.nodes} nodes`); continue }
        if (w.doc.boards.length >= CANVAS_LIMITS.boards) { this.err(`draw: the canvas holds ${CANVAS_LIMITS.boards} boards, the most it can show: ${board.header.name} was not added. Remove boards nobody needs first`); continue }
        for (const m of at.moves) { const b = w.boardById(m.id); if (b) w.setQa({ ...b, header: { ...b.header, x: m.x, y: m.y } }) }
        w.addBoard(board)
        for (const n of nodes) if (n.type === "COMPONENT" || n.type === "COMPONENT_SET") { w.doc.components[n.id] = { name: n.name }; w.meta.components = true }
        this.afterNodes(board, nodes)
        this.fromKit(board, nodes)
        w.addedScenes.push(compactTree(nodes, w.compactCtx(false)))
      }
    } else {
      const { board, node } = parent
      const pinfo = parentOf(node)
      const res = expandScene(scene, ctx, { parentId: node.id, parent: pinfo, web: (board.nodes[0]?.w ?? 0) >= WEB_FROM })
      this.collect(res.errors, res.warnings)
      this.noteRenames(res.idMap)
      if (res.errors.length) return
      if (node.type === "INSTANCE") { this.err("draw: an instance cannot hold nodes", "draw into the frame that holds it"); return }
      const insertAt = this.endOfSubtree(board.nodes, node.id)
      const nodes = [...board.nodes.slice(0, insertAt), ...res.nodes, ...board.nodes.slice(insertAt)]
      if (nodes.length > CANVAS_LIMITS.nodes) { this.err(`draw: the board would have more than ${CANVAS_LIMITS.nodes} nodes`); return }
      const next = { ...board, nodes }
      w.replace(next)
      this.afterNodes(next, res.nodes)
      this.fromKit(next, res.nodes)
      boardRef = board.header.id
      w.addedScenes.push(compactTree(res.nodes, w.compactCtx(false)))
    }
    this.resolvePending()
  }

  /** The index in `nodes` after the last node of the subtree of `id`. */
  private endOfSubtree(nodes: CanvasNode[], id: string): number {
    const sub = new Set(subtreeOf(nodes, id).map((n) => n.id))
    let last = nodes.findIndex((n) => n.id === id)
    nodes.forEach((n, i) => { if (sub.has(n.id)) last = i })
    return last + 1
  }

  /** After nodes were added: kit components they use are written into the document. */
  private afterNodes(_board: Board, nodes: CanvasNode[]): void {
    const w = this.work
    const ids = kitIdsUsed(nodes)
    if (!ids.length) return
    const before = w.doc.index.pages.length
    const added = ensureKit(w.doc, ids)
    for (const id of added) { const b = w.boardById(id); if (b) { w.orig.set(id, null); w.touched.add(id); for (const n of b.nodes) w.used.add(n.id) } }
    if (added.length) { w.meta.components = true; if (w.doc.index.pages.length !== before) w.meta.index = true }
  }

  private noteRenames(idMap: Record<string, string>): void {
    for (const [from, to] of Object.entries(idMap)) if (from !== to) this.work.renamed[from] = to
  }

  private collect(errors: Array<{ line: number; message: string; hint?: string }>, warnings: Array<{ line: number; message: string; hint?: string }>): void {
    for (const e of errors) this.err(e.message, e.hint, e.line)
    for (const x of warnings) this.wl(x.message, x.hint, x.line)
  }

  /** Links written before their screen existed (`go=screen:x` with no board) are resolved when the board appears. */
  private resolvePending(): void {
    const w = this.work
    for (const b of [...w.doc.boards]) {
      if (b.header.page === "kit") continue
      let changed = false
      const nodes = b.nodes.map((n) => {
        const go = n.gora?.go
        if (!go || (n.interactions ?? []).some((i) => (i.actions ?? []).some((a) => a.type === "NODE"))) return n
        w.near = b.nodes[0]?.w ?? null
        const target = w.findBoard(go)
        if (!target) return n
        changed = true
        return { ...n, interactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: target.header.id, navigation: "NAVIGATE" }] }] } as CanvasNode
      })
      if (changed) w.replace({ ...b, nodes })
    }
  }

  /** `base` on any editing action: the board must still be at that rev. */
  private baseOf(board: Board): void {
    if (this.base === undefined || this.baseSeen.has(board.header.id)) return
    this.baseSeen.add(board.header.id)
    this.checkBase(board.header.id, this.base)
  }

  private checkBase(boardRef: string, base: string): void {
    const b = this.work.findBoard(boardRef)
    if (b && boardRev(b) !== base) this.err(`The board ${b.header.name} changed since rev ${base} (now ${boardRev(b)})`, "get it again before editing")
  }

  // ---- set ----
  private itemsOf(c: Call): Call[] {
    if (Array.isArray(c.items) && c.items.length) return c.items as Call[]
    return [c]
  }

  /** `key=value ...` out of an item: the `props` string/object, plus any other key of the item itself. */
  private propsOf(item: Call, skip: readonly string[]): Array<[string, string]> | string {
    const entries: Array<[string, string]> = []
    const skipSet = new Set([...skip, "id", "ids", "sel", "board", "action", "props", "into", "dry", "base", "scene"])
    const add = (k: string, v: unknown): void => {
      if (v === undefined || v === null || v === false) return
      entries.push([k, v === true ? "true" : typeof v === "object" ? JSON.stringify(v) : String(v)])
    }
    let text = ""
    if (typeof item.props === "string") text = item.props
    else if (typeof item.props === "object" && item.props) for (const [k, v] of Object.entries(item.props)) add(k, v)
    for (const [k, v] of Object.entries(item)) if (!skipSet.has(k)) add(k, v)
    return text ? [text, ...entries.map(([k, v]) => `${k}=${/[\s"]/.test(v) ? JSON.stringify(v) : v}`)].join(" ") : entries
  }

  private set(c: Call): void {
    const w = this.work
    if (typeof c.status === "string" && !c.id && !c.ids && !c.sel && !c.items && c.props === undefined) { this.setStatus(c); return }
    for (const item of this.itemsOf(c)) {
      const targets = this.targets(item.id || item.ids || item.sel ? item : { ...item, ...(c.id ? { id: c.id } : {}), ...(c.ids ? { ids: c.ids } : {}), ...(c.sel ? { sel: c.sel } : {}) }, "set")
      const props = this.propsOf(item.props !== undefined || item.id || item.ids || item.sel ? item : { ...item, props: c.props }, ["w", "h"].filter(() => false))
      if (!targets.length) continue
      if (typeof props === "string" ? !props.trim() : !props.length) { this.err("set: nothing to set", "props: \"fill=$surface w=fill\" or keys next to id"); continue }
      for (const t of targets) {
        let board = w.boardById(t.board.header.id)!
        let node = board.nodes.find((n) => n.id === t.node.id)!
        const ctx = w.expandCtx()
        let patchInput: string | Array<[string, string]> = props
        // an element of the kit: its own props (label=, icon=, on) change its call and it is expanded again; the rest is a plain patch
        const kitKeys = !t.virtualId && typeof node.gora?.kit === "string" ? kitPropKeys(tokenizeLine(node.gora.kit)[1]?.text ?? "") : null
        if (kitKeys) {
          const split = splitKitEdits(props, kitKeys)
          if (split.edits.length) {
            const rk = reKit(board.nodes, node.id, split.edits, { ...w.compactCtx(false), ...ctx }, this.parentInfo(board, node))
            if (!rk) { this.err(`set ${node.id}: this kit element was edited by hand, so its props cannot be changed any more`, "draw it again (draw with into) or set the fields of its own nodes"); continue }
            for (const e of rk.errors) this.err(`set ${node.id}: ${e.message}`, e.hint)
            for (const x of rk.warnings) this.wl(`set ${node.id}: ${x.message}`, x.hint)
            if (rk.errors.length) continue
            board = { ...board, nodes: rk.nodes }
            w.replace(board)
            this.afterNodes(board, board.nodes.filter((n) => n.id === node.id))
            node = board.nodes.find((n) => n.id === t.node.id)!
            if (typeof split.rest === "string" ? !split.rest.trim() : !split.rest.length) continue
            patchInput = split.rest
          }
        }
        let extra: Record<string, unknown> = {}
        if (node.type === "INSTANCE" && !t.virtualId) {
          const r = this.instanceProps(node, props, ctx)
          if (r === null) continue
          patchInput = r.rest
          extra = r.extra
        }
        const target = t.virtualId ? ({ ...node, type: "FRAME" } as CanvasNode) : node
        const res = expandPatch(target, patchInput, ctx, this.parentInfo(board, node))
        for (const e of res.errors) this.err(`set ${t.virtualId ?? node.id}: ${e}`)
        for (const x of res.warnings) this.wl(`set ${node.id}: ${x.message}`, x.hint)
        const patch = { ...res.patch, ...extra }
        for (const [k, v] of Object.entries(patch)) {
          if (v === undefined) continue
          if (!Object.hasOwn(FIELD_SCHEMAS, k) || k === "ext") { this.err(`set ${node.id}: ${k} is not a field`); delete patch[k]; continue }
          const r = parseField(k as FieldName, v)
          if (!r.ok) { this.err(`set ${node.id}: ${k}: ${r.message}`); delete patch[k]; continue }
          const bad = rangeProblem(k, r.data ?? v)
          if (bad) { this.err(`set ${node.id}: ${k}: ${bad}`); delete patch[k] }
        }
        if (this.problems.length) continue
        let next = setFields(board, t.virtualId ?? node.id, patch as Partial<Record<FieldName, unknown>>)
        if (res.name !== undefined && !t.virtualId) next = { ...next, nodes: next.nodes.map((n) => (n.id === node.id ? { ...n, name: res.name! } : n)) }
        if (next !== board) {
          w.replace(next)
          this.afterNodes(next, next.nodes.filter((n) => n.id === node.id))
        } else if (!Object.keys(patch).length && res.name === undefined) this.wl(`set ${node.id}: nothing changed`)
      }
    }
    this.resolvePending()
  }

  /** `set` on an instance: component props (label=...) become overrides, the rest is a normal patch. */
  private instanceProps(node: CanvasNode, props: string | Array<[string, string]>, ctx: ExpandCtx): { rest: Array<[string, string]>; extra: Record<string, unknown> } | null {
    const w = this.work
    const toks = typeof props === "string" ? tokenizeLine(props) : props.map(([k, v]) => ({ kind: "kv" as const, key: k, text: v }))
    const kvs: Array<[string, string]> = []
    const flags = new Set<string>()
    const other: string[] = []
    for (const t of toks) { if (t.kind === "kv") kvs.push([t.key!, t.text]); else if (t.kind === "word") { if (["on"].includes(t.text.toLowerCase())) flags.add(t.text.toLowerCase()); else other.push(t.text) } else other.push(JSON.stringify(t.text)) }
    const name = makeCompPrint(w.lookup())(node)?.name ?? w.lookup().nameOf(node.componentId ?? "")
    if (!name) return { rest: [...kvs, ...other.map((o) => [o, ""] as [string, string])], extra: {} }
    const hit = ctx.comp?.(name, kvs, flags) ?? null
    if (!hit) return { rest: kvs, extra: {} }
    if (hit.kind === "error") { this.err(`set ${node.id}: ${hit.message}`, hit.hint); return null }
    if (hit.kind !== "instance") return { rest: kvs, extra: {} }
    const extra: Record<string, unknown> = {}
    const variantGiven = kvs.some(([k]) => k.toLowerCase() === "kind") || flags.size > 0
    const switching = variantGiven && hit.componentId !== node.componentId
    // another variant is another component: the overrides move to its children (same name after the component's id)
    const merged: Record<string, Record<string, unknown>> = {}
    for (const [k, v] of Object.entries(node.overrides ?? {})) merged[switching && node.componentId && k.startsWith(node.componentId) ? `${hit.componentId}${k.slice(node.componentId.length)}` : k] = v
    for (const [k, v] of Object.entries(hit.overrides ?? {})) merged[k] = { ...(merged[k] ?? {}), ...v }
    if (Object.keys(merged).length) extra.overrides = merged
    if (switching) extra.componentId = hit.componentId
    for (const [k, v] of Object.entries(hit.own ?? {})) if (k !== "gora" && k !== "layoutSizingHorizontal") extra[k] = v
    return { rest: [...hit.rest, ...other.map((o) => [o, ""] as [string, string])].filter(([k]) => k), extra }
  }

  // ---- move / delete / dup ----
  private move(c: Call): void {
    const w = this.work
    for (const item of this.itemsOf(c)) {
      let numbersOk = true
      for (const k of ["x", "y", "dx", "dy", "index"] as const) if (item[k] !== undefined && num(item[k]) === undefined) { this.err(`move: ${k}=${String(item[k])} is not a finite number`); numbersOk = false }
      if (!numbersOk) continue
      if (!["x", "y", "dx", "dy", "index", "order", "into"].some((k) => item[k] !== undefined)) { this.err("move: give x, y, dx, dy, into, order or index"); continue }
      for (const t of this.targets(item.id || item.ids || item.sel ? item : { ...item, id: c.id }, "move")) {
        let board = w.boardById(t.board.header.id)!
        const node = board.nodes.find((n) => n.id === t.node.id)!
        if (node.id === board.nodes[0]!.id) {
          // the root of a board: its place on the page
          const x = num(item.x) ?? board.header.x, y = num(item.y) ?? board.header.y
          w.replace({ ...board, header: { ...board.header, x: x + (num(item.dx) ?? 0), y: y + (num(item.dy) ?? 0) } })
          continue
        }
        const patch: Record<string, unknown> = {}
        if (num(item.x) !== undefined) patch.x = num(item.x)
        if (num(item.y) !== undefined) patch.y = num(item.y)
        if (num(item.dx) !== undefined) patch.x = (node.x ?? 0) + num(item.dx)!
        if (num(item.dy) !== undefined) patch.y = (node.y ?? 0) + num(item.dy)!
        if (Object.keys(patch).length) board = setFields(board, node.id, patch as Partial<Record<FieldName, unknown>>)
        const into = typeof item.into === "string" ? item.into : undefined
        const order = typeof item.order === "string" ? item.order : undefined
        if (into || order || num(item.index) !== undefined) {
          const r = this.reorder(board.nodes, node.id, into, order, num(item.index))
          if (typeof r === "string") { this.err(`move ${node.id}: ${r}`); continue }
          board = { ...board, nodes: r }
        }
        if (board !== w.boardById(board.header.id)) w.replace(board)
      }
    }
  }

  /** Re-parent and/or re-order a subtree. `order`: front, back, up, down, above:<id>, below:<id>. */
  private reorder(nodes: CanvasNode[], id: string, into: string | undefined, order: string | undefined, index: number | undefined): CanvasNode[] | string {
    const node = nodes.find((n) => n.id === id)!
    const sub = subtreeOf(nodes, id)
    const subIds = new Set(sub.map((n) => n.id))
    const parentId = into ?? node.p
    if (parentId === undefined) return "the root cannot be moved inside"
    const parent = nodes.find((n) => n.id === parentId)
    if (!parent) return `no node ${parentId} to move into`
    if (subIds.has(parentId)) return "a node cannot go into itself"
    if (parent.type === "INSTANCE") return "an instance cannot hold nodes"
    const rest = nodes.filter((n) => !subIds.has(n.id))
    const siblings = rest.filter((n) => n.p === parentId)
    let pos = siblings.length
    const cur = nodes.filter((n) => n.p === parentId).findIndex((n) => n.id === id)
    if (order === "front") pos = siblings.length
    else if (order === "back") pos = 0
    else if (order === "up") pos = Math.min(siblings.length, (cur < 0 ? siblings.length : cur) + 1)
    else if (order === "down") pos = Math.max(0, (cur < 0 ? siblings.length : cur) - 1)
    else if (order && /^(above|below):/.test(order)) {
      const ref = order.split(":")[1]!
      const at = siblings.findIndex((n) => n.id === ref)
      if (at < 0) return `${ref} is not a sibling to place it ${order.split(":")[0]}`
      pos = order.startsWith("above") ? at + 1 : at
    } else if (index !== undefined) pos = Math.max(0, Math.min(siblings.length, index))
    else if (into) pos = siblings.length
    else pos = cur < 0 ? siblings.length : cur
    // insert before the sibling now at `pos` (or after the parent's last descendant)
    const moved = sub.map((n) => (n.id === id ? { ...n, p: parentId } : n))
    let at: number
    if (pos < siblings.length) at = rest.findIndex((n) => n.id === siblings[pos]!.id)
    else at = this.endOfSubtree(rest, parentId)
    return [...rest.slice(0, at), ...moved, ...rest.slice(at)]
  }

  private del(c: Call): void {
    const w = this.work
    const ids = this.idsOf(c)
    if (!ids.length && typeof c.board === "string") {
      const b = w.findBoard(c.board)
      if (!b) { this.err(`delete: no board ${c.board}`); return }
      if (b.header.page === "kit") { this.err("delete: the kit boards are not deleted"); return }
      w.removeBoard(b.header.id)
      return
    }
    if (!ids.length) { this.err("delete: give id, ids, sel, or board"); return }
    for (const t of this.targets({ ids }, "delete")) {
      if (t.virtualId) { this.err(`delete ${t.virtualId}: a child of an instance is hidden, not deleted`, "set id=... hide"); continue }
      const board = w.boardById(t.board.header.id)!
      if (t.node.id === board.nodes[0]!.id) { w.removeBoard(board.header.id); continue }
      const gone = new Set(subtreeOf(board.nodes, t.node.id).map((n) => n.id))
      w.replace({ ...board, nodes: board.nodes.filter((n) => !gone.has(n.id)) })
    }
  }

  private dup(c: Call): void {
    const w = this.work
    for (const t of this.targets(c, "dup")) {
      const board = w.boardById(t.board.header.id)!
      if (t.node.id === board.nodes[0]!.id) { this.err("dup: a board is not duplicated here", "draw it again with another screen key"); continue }
      const sub = subtreeOf(board.nodes, t.node.id)
      const map = new Map<string, string>()
      for (const n of sub) map.set(n.id, w.newId(n.id.replace(/\d+$/, "").replace(/[^A-Za-z]/g, "") || "n"))
      const free = !parentOf(board.nodes.find((n) => n.id === t.node.p)!).layout
      const copy = sub.map((n) => {
        const o = { ...n, id: map.get(n.id)! } as CanvasNode
        if (n.id === t.node.id) { if (free) { o.x = (n.x ?? 0) + 16; o.y = (n.y ?? 0) + 16 } } else o.p = map.get(n.p!)!
        return o
      })
      const at = this.endOfSubtree(board.nodes, t.node.id)
      w.replace({ ...board, nodes: [...board.nodes.slice(0, at), ...copy, ...board.nodes.slice(at)] })
      w.addedScenes.push(`(duplicate) ${map.get(t.node.id)}`)
    }
  }

  // ---- align / distribute / fit ----
  private align(c: Call, distribute: boolean): void {
    const w = this.work
    const ts = this.targets(c, distribute ? "distribute" : "align")
    if (ts.length < (distribute ? 3 : 2)) { if (ts.length) this.err(`${distribute ? "distribute" : "align"}: needs at least ${distribute ? 3 : 2} nodes`); return }
    const boardId = ts[0]!.board.header.id
    if (ts.some((t) => t.board.header.id !== boardId)) { this.err("align: the nodes are on different boards"); return }
    let board = w.boardById(boardId)!
    const nodes = ts.map((t) => board.nodes.find((n) => n.id === t.node.id)!)
    const pids = new Set(nodes.map((n) => n.p))
    if (pids.size !== 1) { this.err("align: the nodes have different parents (move them into one frame first)"); return }
    const parent = board.nodes.find((n) => n.id === nodes[0]!.p)
    if (parent && parentOf(parent).layout) { this.err(`align: ${parent.name} lays its children out itself`, "use jc= and ai= on the frame, or gap="); return }
    const to = String(c.to ?? "").toLowerCase()
    const b = (n: CanvasNode) => ({ x: n.x ?? 0, y: n.y ?? 0, w: n.w ?? 0, h: n.h ?? 0 })
    const bounds = nodes.reduce((m, n) => { const q = b(n); return { x0: Math.min(m.x0, q.x), y0: Math.min(m.y0, q.y), x1: Math.max(m.x1, q.x + q.w), y1: Math.max(m.y1, q.y + q.h) } }, { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity })
    if (!distribute) {
      const ok = ["left", "right", "top", "bottom", "hcenter", "vcenter", "center"]
      if (!ok.includes(to)) { this.err(`align: to=${to || "?"} is not known`, ok.join(", ")); return }
      for (const n of nodes) {
        const q = b(n)
        const patch: Record<string, number> = {}
        if (to === "left") patch.x = bounds.x0
        else if (to === "right") patch.x = bounds.x1 - q.w
        else if (to === "hcenter" || to === "center") patch.x = (bounds.x0 + bounds.x1) / 2 - q.w / 2
        if (to === "top") patch.y = bounds.y0
        else if (to === "bottom") patch.y = bounds.y1 - q.h
        else if (to === "vcenter" || to === "center") patch.y = (bounds.y0 + bounds.y1) / 2 - q.h / 2
        board = setFields(board, n.id, patch)
      }
    } else {
      const horizontal = ["x", "h", "horizontal"].includes(to) || to === ""
      if (!["x", "y", "h", "v", "horizontal", "vertical", ""].includes(to)) { this.err(`distribute: to=${to} is not known`, "x or y"); return }
      const sorted = [...nodes].sort((a, z) => (horizontal ? (a.x ?? 0) - (z.x ?? 0) : (a.y ?? 0) - (z.y ?? 0)))
      const total = sorted.reduce((s, n) => s + (horizontal ? n.w ?? 0 : n.h ?? 0), 0)
      const span = horizontal ? bounds.x1 - bounds.x0 : bounds.y1 - bounds.y0
      const gap = (span - total) / (sorted.length - 1)
      let at = horizontal ? bounds.x0 : bounds.y0
      for (const n of sorted) { board = setFields(board, n.id, horizontal ? { x: at } : { y: at }); at += (horizontal ? n.w ?? 0 : n.h ?? 0) + gap }
    }
    w.replace(board)
  }

  private fit(c: Call): void {
    const w = this.work
    const ref = typeof c.board === "string" ? c.board : undefined
    const board = ref ? w.findBoard(ref) : typeof c.id === "string" ? w.boardOfNode(c.id) : undefined
    if (!board) { this.err("fit: give board (or the id of a node on it)"); return }
    const id = typeof c.id === "string" && !ref ? c.id : board.nodes[0]!.id
    const root = board.nodes.find((n) => n.id === id)
    if (!root) { this.err(`fit: no node ${id}`); return }
    const nw = num(c.w) ?? root.w ?? 0, nh = num(c.h) ?? root.h ?? 0
    const nodes = board.nodes.map((n) => ({ ...n }))
    const byParent = new Map<string, CanvasNode[]>()
    for (const n of nodes) if (n.p !== undefined) { const l = byParent.get(n.p); if (l) l.push(n); else byParent.set(n.p, [n]) }
    const resize = (n: CanvasNode, w2: number, h2: number): void => {
      const ow = n.w ?? 0, oh = n.h ?? 0
      const dw = w2 - ow, dh = h2 - oh
      n.w = w2; n.h = h2
      if (parentOf(n).layout || n.type === "INSTANCE") return
      for (const k of byParent.get(n.id) ?? []) {
        const ch = k.constraints?.horizontal ?? "MIN", cv = k.constraints?.vertical ?? "MIN"
        let x = k.x ?? 0, y = k.y ?? 0, kw = k.w ?? 0, kh = k.h ?? 0
        if (ch === "MAX" || ch === "RIGHT") x += dw
        else if (ch === "CENTER") x += dw / 2
        else if (ch === "STRETCH" || ch === "LEFT_RIGHT") kw += dw
        else if (ch === "SCALE" && ow > 0) { x = (x / ow) * w2; kw = (kw / ow) * w2 }
        if (cv === "MAX" || cv === "BOTTOM") y += dh
        else if (cv === "CENTER") y += dh / 2
        else if (cv === "STRETCH" || cv === "TOP_BOTTOM") kh += dh
        else if (cv === "SCALE" && oh > 0) { y = (y / oh) * h2; kh = (kh / oh) * h2 }
        k.x = Math.round(x * 100) / 100; k.y = Math.round(y * 100) / 100
        if (kw !== (k.w ?? 0) || kh !== (k.h ?? 0)) resize(k, Math.round(kw * 100) / 100, Math.round(kh * 100) / 100)
      }
    }
    resize(nodes.find((n) => n.id === id)!, nw, nh)
    w.replace({ ...board, nodes })
  }

  // ---- components, instances ----
  private component(c: Call): void {
    const w = this.work
    for (const t of this.targets(c, "component")) {
      const board = w.boardById(t.board.header.id)!
      const n = t.node
      if (!["FRAME", "GROUP", "RECTANGLE", "ELLIPSE"].includes(n.type)) { this.err(`component ${n.id}: a ${n.type.toLowerCase()} cannot become a component`, "wrap it in a frame first"); continue }
      const name = typeof c.name === "string" ? c.name : n.name
      w.replace({ ...board, nodes: board.nodes.map((x) => (x.id === n.id ? ({ ...x, type: "COMPONENT", name } as CanvasNode) : x)) })
      w.doc.components[n.id] = { name }
      w.meta.components = true
      w.addedScenes.push(`(component) ${n.id} ${name}: place it with comp ${name}`)
    }
  }

  private inst(c: Call): void {
    const comp = typeof c.component === "string" ? c.component : typeof c.name === "string" ? c.name : undefined
    if (!comp) { this.err("inst: give component (a name or an id)", `kit: ${KIT_HELP}`); return }
    const props = typeof c.props === "string" ? c.props : typeof c.props === "object" && c.props ? Object.entries(c.props).map(([k, v]) => `${k}=${JSON.stringify(String(v))}`).join(" ") : ""
    const pos = num(c.x) !== undefined && num(c.y) !== undefined ? ` ${num(c.x)},${num(c.y)}` : ""
    const into = typeof c.into === "string" ? c.into : typeof c.id === "string" ? c.id : undefined
    if (!into && typeof c.board !== "string") { this.err("inst: give into (the frame to put it in) or board"); return }
    this.draw({ ...c, action: "draw", scene: `comp ${JSON.stringify(comp)}${pos} ${props}`.trim(), ...(into ? { into } : {}) })
  }

  private style(c: Call): void {
    const w = this.work
    for (const item of this.itemsOf(c)) {
      const name = typeof item.name === "string" ? item.name : undefined
      if (!name) { this.err("style: give name"); continue }
      const props = typeof item.props === "string" ? item.props : undefined
      if (props) {
        w.doc.styles[name] = { name, styleType: /\b(font|c|ta|ls|lh|case)=/.test(props) ? "TEXT" : "FILL", description: props } as never
        w.meta.styles = true
        w.warn(`style ${name} saved: ${props}`)
      }
      const targets = this.idsOf(item).length || typeof item.sel === "string" ? this.targets(item, "style") : []
      if (!props && !targets.length) {
        const saved = w.doc.styles[name]?.description
        if (!saved) { this.err(`style: no style ${name}`, "style {name, props:\"fill=$surface r=16\"} saves it; add ids to apply it"); continue }
      }
      const text = props ?? w.doc.styles[name]?.description
      if (!text) continue
      for (const t of targets) this.set({ action: "set", id: t.virtualId ?? t.node.id, props: text })
    }
  }

  private variable(c: Call): void {
    const w = this.work
    for (const item of this.itemsOf(c)) {
      const name = typeof item.name === "string" ? item.name.replace(/^\$/, "") : undefined
      if (!name || !/^[A-Za-z][A-Za-z0-9_.-]{0,40}$/.test(name)) { this.err("var: give name (letters and digits, like accent2)"); continue }
      const type = item.type === "FLOAT" ? "FLOAT" : "COLOR"
      const light = item.light ?? item.value, dark = item.dark ?? item.value ?? item.light
      if (light === undefined) { this.err(`var ${name}: give light and dark (or value)`); continue }
      const conv = (v: unknown): string | number | null => {
        if (type === "FLOAT") return Number.isFinite(Number(v)) ? Number(v) : null
        const m = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(String(v).trim())
        if (!m) return null
        const h = m[1]!.toLowerCase()
        return `#${h.length === 3 ? h.split("").map((x) => x + x).join("") : h}`
      }
      const lv = conv(light), dv = conv(dark)
      if (lv === null || dv === null) { this.err(`var ${name}: ${String(light)} / ${String(dark)} are not ${type === "COLOR" ? "colours like #0034ff" : "numbers"}`); continue }
      let col = w.doc.variables.collections.find((x) => x.id === GORA_COLLECTION_ID)
      if (!col) {
        // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
        col = { id: GORA_COLLECTION_ID, name: "Токены", defaultModeId: "light", modes: [{ modeId: "light", name: "Light" }, { modeId: "dark", name: "Dark" }], variables: [] }
        w.doc.variables.collections.push(col)
      }
      const existing = col.variables.find((v) => v.name === name)
      const entry = { id: existing?.id ?? `agent:${name}`, name, type: type as "COLOR" | "FLOAT", values: { light: lv, dark: dv } }
      if (existing) col.variables[col.variables.indexOf(existing)] = entry
      else col.variables.push(entry)
      w.meta.variables = true
      w.warn(`token $${name} = ${lv} / ${dv}`)
    }
  }

  // ---- link / bind ----
  private link(c: Call): void {
    const w = this.work
    for (const item of this.itemsOf(c)) {
      const to = typeof item.to === "string" ? item.to : typeof c.to === "string" ? c.to : undefined
      const fromIds = (() => {
        const f = item.from ?? c.from
        const ids = Array.isArray(f) ? f.map(String) : typeof f === "string" ? [f] : []
        if (typeof item.id === "string") ids.push(item.id)
        if (Array.isArray(item.ids)) ids.push(...item.ids.map(String))
        if (typeof item.sel === "string") ids.push(...this.select(item.sel).map((n) => n.id))
        return ids
      })()
      if (!to && !fromIds.length) { this.resolvePending(); w.warn("pending links resolved"); continue }
      if (!to || !fromIds.length) { this.err("link: give from (node ids) and to (a screen key, board id or name, back, url:...)"); continue }
      const bits = [`go=${/[\s"]/.test(to) ? JSON.stringify(to) : to}`]
      for (const k of ["trigger", "anim", "ms", "ease"] as const) { const v = item[k] ?? c[k]; if (v !== undefined) bits.push(`${k === "trigger" ? "on" : k}=${String(v)}`) }
      for (const id of fromIds) this.set({ action: "set", id, props: bits.join(" ") })
    }
  }

  private bind(c: Call): void {
    for (const item of this.itemsOf(c)) {
      const props = this.propsOf(item, [])
      const text = typeof props === "string" ? props : props.map(([k, v]) => `${k}=${/[\s"]/.test(v) ? JSON.stringify(v) : v}`).join(" ")
      const bindVal = /(?:^|\s)bind=("[^"]*"|\S+)/.exec(text)?.[1]?.replace(/^"|"$/g, "")
      if (!bindVal) { this.err("bind: give bind=\"POST /api/orders\" (or an endpoint key / a data field)"); continue }
      if (!/^(GET|POST|PUT|PATCH|DELETE)\s+\/\S*$/.test(bindVal) && !/^endpoint:/.test(bindVal) && !/^[A-Za-z][\w.-]*(\.[\w-]+)*$/.test(bindVal)) this.wl(`bind ${bindVal}: not an HTTP request like "POST /api/orders" nor a field name`)
      else this.wl(`bind ${bindVal}: recorded; it is not checked against the server plan here`, "design bind checks it against the endpoints")
      this.set({ action: "set", ...(item.id ? { id: item.id } : {}), ...(item.ids ? { ids: item.ids } : {}), ...(item.sel ? { sel: item.sel } : {}), props: text })
    }
  }

  // ---- reads ----
  private userBoards(): Board[] { return this.work.doc.boards.filter((b) => b.header.page !== "kit") }

  private boardsFor(c: Call, cap = 6): Board[] {
    const w = this.work
    const ref = typeof c.board === "string" ? c.board : undefined
    if (ref) {
      const b = w.findBoard(ref)
      if (!b) { const near = suggestToken(ref, w.doc.boards.map((x) => x.header.name)); this.err(`no board ${ref}`, near ? `did you mean ${near}?` : "get lists the boards"); return [] }
      return [b]
    }
    if (typeof c.id === "string") { const b = w.boardOfNode(c.id); if (b) return [b] }
    return this.userBoards().slice(0, cap)
  }

  /** A fresh boards array every time: the renderer caches its node library by the identity of that array, and this one is edited in place. */
  private renderOptions(): RenderOptions { return { doc: { boards: [...this.work.doc.boards], variables: this.work.doc.variables } } }

  private fontsRead: Promise<{ css: string; families: string[] }> | null = null
  /** The project's downloaded fonts (Google Fonts): read once per call, handed to the page of every shot and measurement and to the check, so a font that is on the page is not reported as missing. */
  private projFonts(): Promise<{ css: string; families: string[] }> {
    return (this.fontsRead ??= (async () => {
      const env = this.deps.fontEnv === undefined ? (process.env.VITEST ? null : {}) : this.deps.fontEnv
      if (env) await ensureCanvasFonts(this.info.root, this.work.doc, env)
      return projectFonts(this.info.root).catch(() => ({ css: "", families: [] as string[] }))
    })())
  }

  /** The pictures of the current run of looking ops, each asked for once: a bad one is not waited for twice. */
  private drawn = new Map<string, Promise<BoardMeasure | null>>()
  private measure(board: Board, theme?: "light" | "dark", scale?: number): Promise<BoardMeasure | null> {
    const key = `${board.header.id}|${theme ?? ""}|${scale ?? ""}|${nodesRev(board.nodes)}`
    let picture = this.drawn.get(key)
    if (!picture) {
      picture = this.measureNow(board, theme, scale)
      picture.catch(() => undefined)
      this.drawn.set(key, picture)
    }
    return picture
  }

  /** Starts the pictures of the `shot` and `check` ops from `from` on side by side; the ops then take them in their own order. */
  private drawAhead(from: number): void {
    const w = this.work
    const todo: Array<() => Promise<unknown>> = []
    for (let i = from; i < this.calls.length && DRAWS.has(String(this.calls[i]!.action)); i++) {
      const c = this.calls[i]!
      const ref = typeof c.board === "string" || typeof c.id === "string"
      const one = typeof c.board === "string" ? w.findBoard(c.board) : typeof c.id === "string" ? w.boardOfNode(c.id) : undefined
      if (c.action === "check") { for (const b of ref ? (one ? [one] : []) : this.userBoards().slice(0, 40)) todo.push(() => this.measure(b)); continue }
      const boards = ref ? (one ? [one] : []) : this.userBoards().slice(0, 24)
      const sheet = (c.sheet === true || (!ref && c.sheet !== false)) && boards.length > 1
      const scale = sheet ? 1 : shotScale(c)
      for (const theme of shotThemes(c)) for (const b of boards) todo.push(() => this.measure(b, theme, scale))
    }
    let next = 0
    const worker = async (): Promise<void> => { while (next < todo.length && !this.deps.stopped?.()) await todo[next++]!().catch(() => undefined) }
    for (let n = 0; n < canvasBrowser.parallel; n++) void worker()
  }

  private async measureNow(board: Board, theme?: "light" | "dark", scale?: number): Promise<BoardMeasure | null> {
    const browser = this.deps.browser === undefined ? findBrowser() : this.deps.browser
    if (!browser && !this.deps.measure) return null
    // the pictures of this board and of the boards it may take components from, not of the whole canvas
    const media = await mediaOfBoards(this.info.root, this.work.doc.boards.filter((b) => b.header.id === board.header.id || b.nodes.some((n) => n.type === "COMPONENT"))).catch(() => ({}) as Record<string, string>)
    const pf = await this.projFonts()
    const options: MeasureOptions = { ...this.renderOptions(), ...(theme ? { theme } : {}), ...(scale ? { scale } : {}), ...(pf.families.length ? { fonts: pf.families, extraFontCss: pf.css } : {}), media: (src) => (media as Record<string, string>)[src] ?? null }
    return this.deps.measure ? this.deps.measure(board, options) : measureBoardFull(board, options, browser)
  }

  private async get(c: Call): Promise<void> {
    const w = this.work
    const format = (c.format as string | undefined) ?? "scene"
    const hasBoard = typeof c.board === "string" || typeof c.id === "string"
    if (format === "kit") { this.reads.kit = kitCatalog(); return }
    if (format === "skill") { this.reads.skill = CANVAS_SKILL; skillGiven.add(this.context.chatId); return }
    if (!hasBoard) {
      this.reads.boards = this.userBoards().map((b) => ({ id: b.header.id, name: b.header.name, page: b.header.page, size: `${b.nodes[0]?.w ?? "?"}x${b.nodes[0]?.h ?? "?"}`, ...(b.header.dev ? { dev: b.header.dev } : {}), ...(b.header.screen ? { screen: b.header.screen } : {}), ...(b.header.status ? { status: b.header.status } : {}), nodes: b.nodes.length, rev: boardRev(b) }))
      this.reads.pages = w.doc.index.pages.map((p) => ({ id: p.id, name: p.name }))
      this.reads.components = Object.entries(w.doc.components).filter(([id]) => !isKitId(id)).map(([id, m]) => ({ id, name: m.name })).slice(0, 60)
      this.reads.tokens = w.tokenNames().map((n) => `$${n}`)
      this.reads.kit = KIT_HELP
      return
    }
    const boards = this.boardsFor(c, 1)
    const board = boards[0]
    if (!board) return
    const focus = typeof c.id === "string" && c.id !== board.nodes[0]!.id ? c.id : board.nodes[0]!.id
    if (!board.nodes.some((n) => n.id === focus)) { this.err(`get: no node ${focus} on ${board.header.name}`); return }
    const sub = subtreeOf(board.nodes, focus)
    const rev = boardRev(board)
    const entry: Record<string, unknown> = { id: board.header.id, name: board.header.name, rev, nodes: board.nodes.length }
    if (format === "raw") entry.raw = sub.map((n) => nodeLine(n)).join("\n")
    else if (format === "map") {
      let boxes: Record<string, { x: number; y: number; w: number; h: number }> | null = null
      try { boxes = (await this.measure(board))?.boxes ?? null } catch { boxes = null }
      const byId = new Map(board.nodes.map((n) => [n.id, n] as const))
      const lines = sub.map((n) => {
        const b = boxes?.[n.id]
        const box = b ? `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.w)}x${Math.round(b.h)}` : `${n.x ?? ""},${n.y ?? ""} ${n.w ?? "?"}x${n.h ?? "?"}`
        const texts = n.type === "INSTANCE" ? Object.values(n.overrides ?? {}).map((o) => o.characters).filter((x): x is string => typeof x === "string") : []
        const label = n.type === "TEXT" ? ` ${JSON.stringify((n.characters ?? "").slice(0, 40))}` : n.type === "INSTANCE" ? ` ${w.lookup().nameOf(n.componentId ?? "") ?? ""}${texts.length ? ` ${JSON.stringify(texts.join(" | ").slice(0, 60))}` : ""}` : ""
        const par = n.p && n.id !== focus ? ` in ${byId.get(n.p)?.name ?? n.p}` : ""
        return `${n.id} ${n.gora?.role ?? n.type.toLowerCase()}${label} ${box}${par}`
      })
      entry.map = lines.join("\n")
      entry.boxes = boxes ? "measured" : "from the model (no browser)"
    } else {
      const text = compactTree(board.nodes, w.compactCtx(false), focus)
      entry.scene = text.length > 24_000 ? `${text.slice(0, 24_000)}\n... (cut: get with id= for a part)` : text
    }
    this.reads.board = entry
  }

  private tokens(): void {
    const w = this.work
    const out: Array<{ name: string; light?: unknown; dark?: unknown }> = []
    const seen = new Set<string>()
    for (const col of [...w.doc.variables.collections, ...defaultVariables().collections]) {
      for (const v of col.variables) { if (seen.has(v.name)) continue; seen.add(v.name); out.push({ name: `$${v.name}`, light: v.values.light ?? Object.values(v.values)[0], dark: v.values.dark ?? Object.values(v.values)[1] ?? Object.values(v.values)[0] }) }
    }
    this.reads.tokens = out
  }

  /** Write the record of a check, a picture or a critic onto the board (not for a task in the shared folder: it cannot write there). */
  private canRecord(): boolean { return this.args.dry !== true && !(this.role === "task" && this.info.root === this.info.projectPath) }

  /** In a tool a long side list may be the work itself (projects, chats): the load rules only warn there. */
  private weigh(issues: Issue[]): Issue[] { return this.plan?.kind === "tool" ? issues.map((i) => (i.rule === "menu-load" || i.rule === "filter-load" ? { ...i, severity: "warn" as const } : i)) : issues }

  private async check(c: Call): Promise<void> {
    const w = this.work
    const boards = this.boardsFor(c, 40)
    if (!boards.length && !this.problems.length) { this.reads.checks = []; return }
    interface Done { board: Board; origId: string; m: BoardMeasure | null; issues: Array<Issue | PageIssue>; fixed: string[]; measureNote?: string }
    const done: Done[] = []
    for (const b0 of boards) {
      let board = b0
      let m: BoardMeasure | null = null
      let measureNote: string | undefined
      try { m = await this.measure(board) } catch (e) { measureNote = e instanceof Error ? e.message : String(e) }
      let issues: Array<Issue | PageIssue> = this.weigh(checkBoard({ board, doc: w.doc, fonts: (await this.projFonts()).families, ...(m ? { boxes: m.boxes, text: m.text } : {}) }))
      const fixed: string[] = []
      if (c.fix === "safe") {
        const r = applySafeFixes(board, issues)
        if (r.fixed.length) {
          board = r.board
          for (const f of r.fixed) fixed.push(`${f.id} ${f.rule}: ${f.fix!.note}`)
          w.replace(board)
          // pictures already taken of boards that use this component are stale
          if (board.nodes.some((n) => n.type === "COMPONENT")) this.drawn.clear()
          try { m = await this.measure(board) } catch { /* the first measurement stays */ }
          issues = this.weigh(checkBoard({ board, doc: w.doc, fonts: (await this.projFonts()).families, ...(m ? { boxes: m.boxes, text: m.text } : {}) }))
        }
      }
      done.push({ board, origId: b0.header.id, m, issues, fixed, ...(measureNote ? { measureNote } : {}) })
    }
    // the boards of one page side by side: the same bar in the same place, the same group of buttons built alike
    const measured = done.filter((d) => d.m)
    const pageIssues: PageIssue[] = measured.length >= 2 ? lintPage(measured.map((d) => ({ board: d.board, boxes: d.m!.boxes }))) : []
    for (const pi of pageIssues) done.find((d) => d.board.header.id === pi.board)?.issues.push(pi)
    for (const d of done) {
      const counts = { error: 0, warn: 0, hint: 0 }
      for (const i of d.issues) counts[i.severity]++
      const order = { error: 0, warn: 1, hint: 2 }
      const sorted = d.issues.map((x, i) => [x, i] as const).sort((a, b) => order[a[0].severity] - order[b[0].severity] || a[1] - b[1]).map(([x]) => x)
      const entry: Record<string, unknown> = { board: d.origId, name: d.board.header.name, ...counts, ...(d.fixed.length ? { fixed: d.fixed } : {}), issues: sorted.slice(0, 40).map(issueView), ...(sorted.length > 40 ? { more: sorted.length - 40 } : {}), layout: d.m ? "measured" : `not measured${d.measureNote ? `: ${d.measureNote}` : ""}`, ...(counts.error + counts.warn === 0 ? { clean: true } : {}) }
      if (this.canRecord()) {
        const rec = this.record(d.board, (b) => recordCheck(b, { errors: counts.error, warns: counts.warn, measured: !!d.m }, this.now()))
        const gate = this.gate(rec)
        entry.review = gate.ok ? "ready: set {board, status:review} is allowed" : `not yet: ${gate.reasons.join("; ")}`
      }
      this.checks.push(entry)
    }
    if (measured.length >= 2) this.reads.pageChecked = { boards: measured.length, pageIssues: pageIssues.length }
  }

  private shotDir(): string { return this.deps.shotsDir ?? join(this.info.root, ".gora", "design", "canvas-shots") }

  /** A picture file of the project folder; older pictures of the same board and theme are removed so the folder does not grow. */
  private writeShot(dir: string, stem: string, theme: string, tag: string, png: Buffer): Promise<string> {
    return withDesignLock(this.info.root, () => this.writeShotFile(dir, stem, theme, tag, png))
  }

  private async writeShotFile(dir: string, stem: string, theme: string, tag: string, png: Buffer): Promise<string> {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, ".gitignore"), "*\n", { flag: "w", mode: 0o600 }).catch(() => undefined)
    const file = join(dir, `${stem}-${tag}-${theme}.png`)
    await writeFile(file, png, { mode: 0o600 })
    try {
      for (const f of await readdir(dir)) if (f.startsWith(`${stem}-`) && f.endsWith(`-${theme}.png`) && f !== `${stem}-${tag}-${theme}.png`) await rm(join(dir, f), { force: true })
    } catch { /* the folder is only a convenience */ }
    return file
  }

  /**
   * A picture of a board at scale 2 in both themes (one theme with `theme`, another scale with `scale`), or, with no board or `sheet:true`,
   * a contact sheet of all the boards in both themes. Each picture is a record on the board (the gate of `status=review` reads it).
   */
  private async shot(c: Call): Promise<void> {
    const w = this.work
    const ref = typeof c.board === "string" || typeof c.id === "string"
    const sheet = c.sheet === true || (!ref && c.sheet !== false)
    const boards = ref ? this.boardsFor(c, 1) : this.userBoards().slice(0, 24)
    if (!boards.length && !this.problems.length) { this.err("shot: there is no board to draw yet"); return }
    const themes = shotThemes(c)
    const scale = shotScale(c)
    const dir = this.shotDir()
    for (const theme of themes) {
      if (sheet && boards.length > 1) {
        const items: Array<{ png: Buffer; width: number; height: number; label: string }> = []
        const used: Board[] = []
        for (const board of boards) {
          let m: BoardMeasure | null
          try { m = await this.measure(board, theme, 1) } catch (e) { this.err(`shot ${board.header.name}: ${e instanceof Error ? e.message : String(e)}`); continue }
          if (!m) { this.err("shot: no headless browser here, so no picture", "get {board, format:map} lists the nodes with their boxes instead"); return }
          items.push({ png: m.png, width: m.width, height: m.height, label: `${board.header.name}${board.header.status ? ` · ${board.header.status}` : ""}` })
          used.push(board)
        }
        if (!items.length) continue
        const browser = this.deps.browser === undefined ? findBrowser() : this.deps.browser
        const img = await (this.deps.sheet ? this.deps.sheet(items, theme) : contactSheetPng(items, theme, browser))
        const file = await this.writeShot(dir, "sheet", theme, createHash("sha1").update(used.map((b) => `${b.header.id}:${qaRev(b)}`).join(",")).digest("hex").slice(0, 8), img.png)
        this.shots.push({ sheet: true, boards: used.map((b) => b.header.id), path: file, size: `${img.width}x${img.height}`, theme, scale: 1 })
        if (this.canRecord()) for (const b of used) this.record(b, (now) => recordShot(now, theme, 1, this.now()))
        continue
      }
      for (const board of boards) {
        let m: BoardMeasure | null
        try { m = await this.measure(board, theme, scale) } catch (e) { this.err(`shot ${board.header.name}: ${e instanceof Error ? e.message : String(e)}`); continue }
        if (!m) { this.err("shot: no headless browser here, so no picture", "get {board, format:map} lists the nodes with their boxes instead"); continue }
        let png = m.png
        const marks: Array<{ n: number; id: string; label: string }> = []
        if (c.marks === true) {
          const picked = markable(board, m.boxes)
          const list = picked.map((n, i) => ({ n: i + 1, box: m!.boxes[n.id]! }))
          picked.forEach((n, i) => marks.push({ n: i + 1, id: n.id, label: n.type === "TEXT" ? JSON.stringify((n.characters ?? "").slice(0, 30)) : n.type === "INSTANCE" ? `comp ${w.lookup().nameOf(n.componentId ?? "") ?? ""}` : (n.gora?.role ?? n.gora?.icon ?? n.name) }))
          if (list.length) { const m2 = await this.measure(withMarks(board, list), theme, scale); if (m2) png = m2.png }
        }
        const file = await this.writeShot(dir, `${slugOf(board.header.name)}-${board.header.id.replace(/[^A-Za-z0-9]/g, "")}`, theme, `${qaRev(board)}${marks.length ? "-marks" : ""}`, png)
        this.shots.push({ board: board.header.id, name: board.header.name, path: file, size: `${m.width}x${m.height}`, theme, scale, ...(marks.length ? { marks } : {}) })
        if (this.canRecord()) this.record(board, (now) => recordShot(now, theme, scale, this.now()))
      }
    }
    if (ref && boards.length === 1 && isUiKitBoard(boards[0]!)) this.kitShown.push({ id: boards[0]!.header.id, theme: themes[0]! })
  }

  private kitShown: Array<{ id: string; theme: "light" | "dark" }> = []
  /** An element is judged beside its family: the UI kit in one picture, once per call however many elements it drew. */
  private async kitSheet(): Promise<void> {
    if (!this.kitShown.length) return
    const { theme } = this.kitShown[0]!
    const asked = new Set(this.kitShown.map((k) => k.id))
    const kit = this.userBoards().filter(isUiKitBoard)
    if (kit.length < 2) return
    const shown = [...kit.filter((b) => asked.has(b.header.id)), ...kit.filter((b) => !asked.has(b.header.id))].slice(0, 12)
    try {
      const items: Array<{ png: Buffer; width: number; height: number; label: string }> = []
      const drawn = await Promise.all(shown.map((b) => this.measure(b, theme, 1)))
      drawn.forEach((m, i) => { if (m) items.push({ png: m.png, width: m.width, height: m.height, label: shown[i]!.header.name }) })
      if (items.length < 2) return
      const img = await (this.deps.sheet ? this.deps.sheet(items, theme) : contactSheetPng(items, theme, this.deps.browser === undefined ? findBrowser() : this.deps.browser))
      this.shots.push({ kit: true, note: "the elements of this call first, beside the rest of the UI kit: one family?", path: await this.writeShot(this.shotDir(), "ui-kit", theme, createHash("sha1").update(shown.map((b) => `${b.header.id}:${nodesRev(b.nodes)}`).join(",")).digest("hex").slice(0, 8), img.png), size: `${img.width}x${img.height}`, theme, scale: 1 })
    } catch (e) { this.wl(`the UI kit beside it could not be drawn: ${e instanceof Error ? e.message : String(e)}`) }
  }

  /**
   * The independent reviewer: a model with eyes gets the pictures (both themes), the brief and the rubric, and answers with findings per
   * board. The author cannot write the verdict: it is recorded here, on the content it saw, and `status=review` is refused while it holds a blocker.
   */
  private async critic(c: Call): Promise<void> {
    const w = this.work
    const ref = typeof c.board === "string" || typeof c.id === "string"
    const asked = ref ? this.boardsFor(c, 1) : this.userBoards().slice(0, 24)
    if (!asked.length) { if (!this.problems.length) this.err("critic: there is no board to look at yet"); return }
    // an element is judged with its whole kit, a screen with its other size
    const kit = ref && isUiKitBoard(asked[0]!)
    const pair = ref && !kit ? pairOf(asked[0]!, this.userBoards()) : undefined
    const boards = kit ? [asked[0]!, ...this.userBoards().filter((b) => b !== asked[0] && isUiKitBoard(b))].slice(0, 12) : pair ? [asked[0]!, pair] : asked
    const images: Array<{ data: string; mediaType: string }> = []
    const pictures: string[] = []
    const show = (png: Buffer, what: string): void => { images.push({ data: png.toString("base64"), mediaType: "image/png" }); pictures.push(what) }
    for (const theme of ["light", "dark"] as const) {
      const items: Array<{ png: Buffer; width: number; height: number; label: string }> = []
      for (const board of boards) {
        let m: BoardMeasure | null
        try { m = await this.measure(board, theme, boards.length === 1 && (board.nodes[0]?.h ?? 0) <= 3600 ? 2 : 1) } catch (e) { this.err(`critic ${board.header.name}: ${e instanceof Error ? e.message : String(e)}`); return }
        if (!m) { this.err("critic: no headless browser here, so there is nothing to show the reviewer"); return }
        items.push({ png: m.png, width: m.width, height: m.height, label: `${board.header.name} #${board.header.id}${board.header.status ? ` · ${board.header.status}` : ""}` })
      }
      if (ref && !kit) {
        // what a person sees before the first scroll comes alone: that is where they decide to stay
        for (const it of theme === "light" ? items : []) { const top = firstScreen(it); if (top) show(top, `${it.label}: the first screen without scrolling`) }
        for (const it of items) show(it.png, `${it.label}, ${theme} theme`)
      } else {
        const png = items.length === 1 ? items[0]!.png : (await (this.deps.sheet ? this.deps.sheet(items, theme) : contactSheetPng(items, theme, this.deps.browser === undefined ? findBrowser() : this.deps.browser))).png
        if (kit && items.length > 1) show(items[0]!.png, `${items[0]!.label} alone, ${theme} theme`)
        show(png, items.length === 1 ? `${items[0]!.label}, ${theme} theme` : `${kit ? "the whole UI kit" : "all boards"}, ${theme} theme`)
      }
    }
    const lint: string[] = []
    for (const b of boards.slice(0, 12)) {
      let m: BoardMeasure | null = null
      try { m = await this.measure(b) } catch { /* lint without boxes */ }
      for (const i of checkBoard({ board: b, doc: w.doc, fonts: (await this.projFonts()).families, ...(m ? { boxes: m.boxes, text: m.text } : {}) }).filter((x) => x.severity !== "hint").slice(0, 6)) lint.push(`${b.header.id} #${i.id} ${i.rule}: ${i.message.slice(0, 140)}`)
    }
    const input = { system: criticRubric(boards), user: criticPrompt({ boards: boards.map((b) => ({ id: b.header.id, name: b.header.name, ...(b.header.screen ? { screen: b.header.screen } : {}) })), plan: this.plan, brand: await this.brandText(), pictures, brief: typeof c.brief === "string" ? c.brief : typeof c.props === "string" ? c.props : "", lint }), images }
    let answer: string
    try {
      answer = this.deps.critic ? await this.deps.critic(input) : await (await import("../life/hub-llm")).oneShotLlm({ system: input.system, user: input.user, images: input.images, model: "sonnet", timeoutMs: 150_000 })
    } catch (e) {
      this.err(`critic: no reviewer with eyes answered (${e instanceof Error ? e.message : String(e)})`, "the layout check and the pictures still stand; look at the pictures yourself")
      return
    }
    const parsed = parseCritic(answer, boards.map((b) => b.header.id))
    const per: Array<Record<string, unknown>> = []
    for (const b of boards) {
      const mine = parsed.findings.filter((f) => f.board === b.header.id || f.board === null)
      const blockers = mine.filter((f) => f.severity === "blocker").length, majors = mine.filter((f) => f.severity === "major").length
      if (this.canRecord() && !parsed.raw) this.record(b, (now) => recordCritic(now, { blockers, majors, summary: mine.filter((f) => f.severity !== "minor").slice(0, 6).map((f) => `${f.what}`).join("; ") || parsed.summary }, this.now()))
      per.push({ board: b.header.id, name: b.header.name, blockers, majors, minors: mine.length - blockers - majors })
    }
    this.reads.critic = { summary: parsed.summary, boards: per, findings: parsed.findings.slice(0, 40), ...(parsed.raw ? { note: "the answer was not the expected JSON, shown as text", raw: parsed.raw.slice(0, 3000) } : {}) }
  }

  private async brandText(): Promise<string> {
    try {
      const b = (await readDesignModel(this.info.root)).brand as unknown as Record<string, unknown> | null
      if (!b) return ""
      const rules = Array.isArray(b.directionRules) ? b.directionRules.map(String).join(" ") : ""
      const list = (v: unknown): string => (Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : String((x as { text?: unknown })?.text ?? ""))).filter(Boolean).join("; ") : "")
      const banned = list(b.prohibitions), own = list(b.rules)
      // the prohibitions first: a long brand is cut from the end
      return [banned && `FORBIDDEN by the brand (a board that does any of these has a blocker): ${banned}.`, own && `Rules of the brand: ${own}.`, b.essence, b.summary, b.mood, rules].filter((x) => typeof x === "string" && x).join(" ")
    } catch { return "" }
  }

  /** `set {board, status:draft|review}`: review is refused without a recorded check, a picture in each theme and no blocker of the critic. */
  private setStatus(c: Call): void {
    const w = this.work
    const ref = typeof c.board === "string" ? c.board : typeof c.id === "string" ? c.id : undefined
    const board = ref ? (w.findBoard(ref) ?? w.boardOfNode(ref)) : undefined
    if (!board) { this.err(`set status: ${ref ? `no board ${ref}` : "give board"}`, "get lists the boards"); return }
    const status = String(c.status)
    if (status === "approved") { this.err(`set status: approved is the owner's mark: the owner approves a screen in the editor`, "set status=review when it is ready for the owner"); return }
    if (status !== "draft" && status !== "review") { this.err(`set status: ${status} is not draft or review`); return }
    if (status === "review") {
      const gate = this.gate(board)
      if (!gate.ok) { this.err(`set status=review refused for ${board.header.name} (${board.header.id}): ${gate.reasons.join("; ")}`, "check {board}, then shot {board} (both themes) and look at the pictures, critic {board}, then set status again"); return }
    }
    if (board.header.status === status) { this.wl(`set status: ${board.header.name} is already ${status}`); return }
    w.replace({ ...board, header: { ...board.header, status } })
    this.reads.status = { board: board.header.id, status }
  }

  // ---- claims ----
  private claim(c: Call, take: boolean): void {
    const w = this.work
    const refs = [...(Array.isArray(c.ids) ? c.ids.map(String) : []), ...(typeof c.board === "string" ? [c.board] : []), ...(typeof c.id === "string" ? [c.id] : [])]
    const ids = refs.map((r) => w.findBoard(r)?.header.id ?? w.boardOfNode(r)?.header.id).filter((x): x is string => !!x)
    if (!take && !refs.length) { const released = releaseScreens(this.info.projectId, this.context.chatId, "all", this.now(), this.deps.sqlite); this.reads.released = released; return }
    if (!ids.length) { this.err(`${take ? "claim" : "release"}: give board ids`, "get lists the boards"); return }
    if (take) {
      const r = claimScreens(this.info.projectId, this.context.chatId, ids.map(claimKeyOf), undefined, this.now(), this.deps.sqlite)
      if (r.rejected.length) for (const x of r.rejected) this.err(`${x.key} is held by another agent until ${new Date(x.until).toISOString()}`)
      else if (!r.claimed.length) this.err("claim: the claims of other agents cannot be read right now", "try again in a moment")
      this.reads.claimed = r.claimed.map((x) => x.key)
      this.reads.holdsHours = Math.round(DESIGN_LIMITS.claimTtlMs / 3_600_000)
    } else this.reads.released = releaseScreens(this.info.projectId, this.context.chatId, ids.map(claimKeyOf), this.now(), this.deps.sqlite)
  }
}

/** The top of a tall picture, as high as a window or a phone; null when the board is no taller, or the picture cannot be cut. */
function firstScreen(p: { png: Buffer; width: number; height: number }): Buffer | null {
  const h = p.width < 700 ? 844 : Math.round(p.width * 0.625)
  if (p.height <= h * 1.2) return null
  try {
    const r = decodePng(p.png)
    const rows = Math.min(r.height, Math.round((h * r.width) / p.width))
    return encodePng({ width: r.width, height: rows, data: r.data.subarray(0, r.width * 4 * rows) })
  } catch { return null }
}

/** Sizes and opacity that no layout can use are refused, not stored. */
function rangeProblem(k: string, v: unknown): string | null {
  if (typeof v !== "number") return null
  if (!Number.isFinite(v)) return "not a finite number"
  if (k === "opacity" && (v < 0 || v > 1)) return "opacity is 0..1 (op=0.5)"
  if ((k === "w" || k === "h" || k === "minWidth" || k === "minHeight" || k === "maxWidth" || k === "maxHeight") && (v <= 0 || v > 20000)) return "size must be between 1 and 20000"
  if ((k === "x" || k === "y") && Math.abs(v) > 100000) return "position is out of range"
  return null
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined)

function issueView(i: Issue): Record<string, unknown> {
  return { rule: i.rule, severity: i.severity, id: i.id, name: i.name, message: i.message, ...(i.fix ? { fix: i.fix.note } : {}) }
}

// used by tests
export { claimKeyOf, compactNode }
