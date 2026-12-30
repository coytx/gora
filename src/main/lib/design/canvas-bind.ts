/**
 * The server side of the canvas links (src/shared/design-canvas/links.ts): what the canvas says about transitions and bindings, written
 * into the screen files and journeys of «Схема» (so deriveLinks, impact, closing and the «Связи» layer see them), and checked against the
 * server layer's requests. Writes go through the design layer's atomic writer; reading never throws for a bad file.
 */
import { DESIGN_LIMITS, designFilePath, parseDesignKey, serializeDesignFile, type DesignScreen } from "../../../shared/design"
import { checkLinks, journeysOfFlows, projectScreen, suggestBinds, type BindSuggestion, type LinkFinding } from "../../../shared/design-canvas/links"
import { canvasCore, canvasRead, canvasWrite } from "./canvas-core"
import { readCanvas, readCanvasShared, type LoadedCanvas } from "./canvas-store"
import { forgetReadings } from "./read-cache"
import { readDesignModel, withDesignLock, writeDesignFile } from "./store"

export interface SyncResult { screens: string[]; journeys: string[]; skipped: string[] }

export interface SyncOptions {
  /** Screens to touch (all when absent). */
  only?: ReadonlySet<string>
  /** Screens that may get a draft file when a board names them and there is none (all when absent). */
  create?: ReadonlySet<string>
  /** `false` leaves the journeys alone: a journey is drafted once, so a flow that is still being drawn must not be fixed yet. */
  journeys?: boolean
}

/**
 * Projects the canvas onto every screen file that has boards (drafting the file of a screen that exists only as boards), and drafts a
 * journey for each flow that has none yet (a journey the owner or an agent already wrote is never replaced). Files that do not change
 * are not written.
 */
export function syncCanvasScreens(root: string, options: SyncOptions = {}): Promise<SyncResult> {
  return canvasWrite("canvas.syncScreens", async () => {
    const { body } = await canvasCore("canvas.syncScreens", { root, only: options.only && [...options.only], create: options.create && [...options.create], journeys: options.journeys })
    forgetReadings(root)
    return JSON.parse(body.toString("utf8")) as SyncResult
  }, () => withDesignLock(root, () => syncLocked(root, options)))
}

async function syncLocked(root: string, options: SyncOptions): Promise<SyncResult> {
  const canvas = await readCanvas(root)
  const out: SyncResult = { screens: [], journeys: [], skipped: [] }
  if (canvas.doc.boards.length === 0) return out
  const loaded = await readDesignModel(root)
  const drafts = new Map<string, DesignScreen>()
  for (const { header } of canvas.doc.boards) {
    const key = header.screen
    if (!key || header.page === "kit" || drafts.has(key) || (options.create && !options.create.has(key))) continue
    const parts = parseDesignKey(key)
    const rel = parts?.kind === "screen" ? designFilePath(key) : null
    // by the file, not by the parsed screen: a broken file is the author's to repair, never to be written over
    if (parts?.kind !== "screen" || !rel || loaded.files.some((f) => f.path === rel)) continue
    drafts.set(key, { key, name: header.name.slice(0, 80), route: `/${parts.slug.replace(/\./g, "/")}`, purpose: header.name.slice(0, DESIGN_LIMITS.text), regions: [], states: [], data: [], actions: [] })
  }
  for (const screen of [...loaded.screens, ...drafts.values()]) {
    if (options.only && !options.only.has(screen.key)) continue
    if (!canvas.doc.boards.some((b) => b.header.screen === screen.key)) continue
    const { screen: next, changed } = projectScreen(screen, canvas.doc)
    if (!changed && !drafts.has(screen.key)) continue
    const rel = designFilePath(screen.key)
    const text = serializeDesignFile("screen", next)
    if (!rel || !text.ok) { out.skipped.push(screen.key); continue }
    // a new file over the limit of screens is refused: that screen is skipped, the rest is written
    try { await writeDesignFile(root, rel, text.text, loaded) } catch { out.skipped.push(screen.key); continue }
    out.screens.push(screen.key)
  }
  if (options.journeys === false) return out
  const have = new Set(loaded.journeys.map((j) => j.key))
  for (const { journey } of journeysOfFlows(canvas.doc)) {
    if (have.has(journey.key)) continue
    const rel = designFilePath(journey.key)
    const text = serializeDesignFile("journey", journey)
    if (!rel || !text.ok) { out.skipped.push(journey.key); continue }
    await writeDesignFile(root, rel, text.text, loaded)
    out.journeys.push(journey.key)
  }
  return out
}

export interface CanvasLinkReport { findings: LinkFinding[]; suggestions: BindSuggestion[] }

/** Findings and proposals of the canvas against the requests the server layer knows (`endpoints`: null when the project has no server to judge by). */
export function checkCanvasLinks(root: string, endpoints: readonly string[] | null): Promise<CanvasLinkReport> {
  return canvasRead("canvas.linkChecks", async () => {
    const { body } = await canvasCore("canvas.linkChecks", { root, endpoints })
    return JSON.parse(body.toString("utf8")) as CanvasLinkReport
  }, () => checkHere(root, endpoints))
}

async function checkHere(root: string, endpoints: readonly string[] | null): Promise<CanvasLinkReport> {
  const { loaded: canvas } = await readCanvasShared(root)
  const key = JSON.stringify(endpoints)
  const hit = reports.get(canvas)
  if (hit?.key === key) return hit.report
  const report = {
    findings: checkLinks(canvas.doc, { endpoints: endpoints ? new Set(endpoints) : null }).slice(0, 200),
    suggestions: suggestBinds(canvas.doc, { endpoints: endpoints ?? [] }).slice(0, 100),
  }
  reports.set(canvas, { key, report })
  return report
}

const reports = new WeakMap<LoadedCanvas, { key: string; report: CanvasLinkReport }>()
