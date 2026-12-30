/**
 * What plan_build and the closing gate know about the code of a screen: the generated view of its frames, the outline, the bindings,
 * the frame pictures, and the last acceptance. Reads the canvas of the working copy; writes the generated files only when asked.
 */
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { findBrowser } from "../../chat-files/screenshot-tool"
import type { DesignFinding } from "../../../../shared/design-findings"
import { paintBoard, paintShadow } from "../canvas-paint"
import { renderBoardPng } from "../canvas-png"
import { readCanvas, mediaOfBoards } from "../canvas-store"
import { projectFonts } from "../figma-fonts"
import { withDesignLock } from "../store"
import { loadAcceptance } from "./acceptance"
import { generate, MANIFEST_PATH, type GeneratedScreen } from "./generate"
import { outlineOf } from "./outline"
import { readManifest, writeGenerated } from "./write"

export interface CodegenFacts {
  /** Changes when any frame of the screen or the generator does (goes into the task key). */
  hash: string
  viewPath: string
  containerPath: string
  views: Array<{ board: string; dev: string; export: string; width: number; height: number; outline: string; pngPath: string | null }>
  bindings: string[]
  /** The text the brief shows as data (outline and bindings, capped). */
  text: string
}

const FRAME_DIR = ".gora/design/codegen/frames"
/** Where the picture of a frame goes. The size word is whatever the board file says, so no separator of it reaches the path. */
export const frameFile = (screenKey: string, dev: string): string => `${FRAME_DIR}/${screenKey.replace(/[^a-z0-9.]+/gi, "-").replace(/^screen-/, "")}-${dev.replace(/[\\/\0]+/g, "-")}.png`

/** How much of a screen's mockup the owner approved: only approved frames are built. */
export type MockupApproval = "approved" | "partial" | "unapproved"
export interface CodegenRun {
  facts: Map<string, CodegenFacts>
  written: string[]
  /** Generated files that were left alone because someone else's text is in them. */
  conflicts: string[]
  warnings: string[]
  /** By screen key, for the screens that have frames. */
  mockups: Map<string, MockupApproval>
}

/** The facts of every screen that has frames in the canvas, by screen key; with `write` the generated files and frame pictures are written into `root`. */
export async function codegenFactsFor(root: string, screens: readonly string[], options: { write: boolean; routeOf?: (key: string) => string | null }): Promise<CodegenRun> {
  const facts = new Map<string, CodegenFacts>()
  const written: string[] = []
  const conflicts: string[] = []
  const mockups = new Map<string, MockupApproval>()
  const loaded = await readCanvas(root).catch(() => null)
  if (!loaded || loaded.doc.boards.length === 0) return { facts, written, conflicts, warnings: [], mockups }
  // code is made from what the owner approved: a frame still in draft is not built (components are not frames of a screen, they come along)
  const isComponentBoard = (b: { nodes: Array<{ type: string }> }): boolean => b.nodes[0]?.type === "COMPONENT" || b.nodes[0]?.type === "COMPONENT_SET"
  for (const key of screens) {
    const frames = loaded.doc.boards.filter((b) => b.header.screen === key && !isComponentBoard(b))
    const approved = frames.filter((b) => b.header.status === "approved").length
    if (frames.length) mockups.set(key, approved === frames.length ? "approved" : approved ? "partial" : "unapproved")
  }
  const doc = { ...loaded.doc, boards: loaded.doc.boards.filter((b) => b.header.status === "approved" || isComponentBoard(b)) }
  const linked = screens.filter((k) => doc.boards.some((b) => b.header.screen === k))
  if (linked.length === 0) return { facts, written, conflicts, warnings: [], mockups }
  const media = await mediaOfBoards(root, doc.boards).catch(() => ({} as Record<string, string>))
  const bytes = (src: string): { bytes: Uint8Array; ext: string } | null => {
    const u = media[src]
    const m = u ? /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,(.+)$/.exec(u) : null
    return m ? { bytes: Buffer.from(m[2]!, "base64"), ext: m[1] === "jpeg" ? "jpg" : m[1] === "svg+xml" ? "svg" : m[1]! } : null
  }
  // the brand's downloaded fonts: the mockups are drawn in them, so the code and the frame pictures must be too
  const fonts = await projectFonts(root).catch(() => ({ css: "", families: [] as string[] }))
  const result = generate(doc, { only: linked, media: bytes, routeOf: options.routeOf, fonts })
  if (options.write) {
    // in turn with gora-core, which writes the same manifest and frame pictures
    const rep = await withDesignLock(root, () => writeGenerated(root, result))
    written.push(...rep.written)
    conflicts.push(...rep.conflicts)
  }
  const browser = findBrowser()
  for (const s of result.screens as GeneratedScreen[]) {
    const views: CodegenFacts["views"] = []
    for (const v of s.views) {
      const board = doc.boards.find((b) => b.header.id === v.board)!
      let pngPath: string | null = null
      if (options.write && browser) {
        try {
          const rel = frameFile(s.key, v.dev)
          const file = join(root, rel)
          const painted = { root, id: board.header.id, theme: "light" as const, stored: true, boards: doc.boards.map((b) => b.header.id) }
          let png = (await paintBoard(painted))?.parts[0]!.png
          if (!png) {
            const started = performance.now()
            png = await renderBoardPng(board, { doc, media: (src) => media[src] ?? null, fonts: fonts.families, extraFontCss: fonts.css }, browser)
            paintShadow(painted, png, performance.now() - started)
          }
          await withDesignLock(root, async () => { await mkdir(dirname(file), { recursive: true }); await writeFile(file, png) })
          pngPath = rel
          written.push(rel)
        } catch { pngPath = null }
      }
      views.push({ board: v.board, dev: v.dev, export: v.exportName, width: v.width, height: v.height, outline: outlineOf(board, doc, 60), pngPath })
    }
    const text = [
      `Generated view: ${s.viewPath} (exports ${s.views.map((v) => v.exportName).join(", ")}); container to write: ${s.containerPath}.`,
      ...views.map((v) => `Frame ${v.dev} (${v.width}x${v.height})${v.pngPath ? `, picture ${v.pngPath}` : ""}, outline:\n${v.outline}`),
      s.bindings.length ? `Bindings:\n${s.bindings.join("\n")}` : "Bindings: none",
    ].join("\n")
    facts.set(s.key, { hash: s.hash, viewPath: s.viewPath, containerPath: s.containerPath, views, bindings: s.bindings, text })
  }
  return { facts, written, conflicts, warnings: result.warnings, mockups }
}

/** The red acceptance of the claimed screens, as blocking findings (the gate of `task_report`). Stale or missing reports block nothing. */
export async function codegenAcceptanceFindings(root: string, claimed: readonly string[]): Promise<DesignFinding[]> {
  const [report, manifest] = await Promise.all([loadAcceptance(root), readManifest(root)])
  if (!report || !manifest) return []
  const out: DesignFinding[] = []
  for (const key of claimed) {
    const acc = report.screens.find((s) => s.key === key)
    const current = manifest.screens.find((s) => s.key === key)
    if (!acc || !current || acc.hash !== current.hash || acc.pass) continue
    const bad = acc.frames.filter((f) => !f.pass)
    const detail = bad.map((f) => `${f.dev}: ${(f.pixelRatio * 100).toFixed(2)}% pixels differ (limit ${(f.thresholds.pixelRatio * 100).toFixed(1)}%)${f.boxesOver.length ? `, ${f.boxesOver.length} boxes off by more than ${f.thresholds.boxPx}px, worst ${f.boxesOver[0]!.id} (${f.boxesOver[0]!.px}px)` : ""}`).join("; ")
    out.push({
      rule: "codegen.acceptance", severity: "block", where: key,
      message: `the built screen does not match its frame: ${detail}`,
      fix: "do not edit Screen.view.tsx by hand: fix the container, or change the frame and generate again, then run the acceptance again", // i18n-ignore: model-facing
    })
  }
  return out
}
export { MANIFEST_PATH }
