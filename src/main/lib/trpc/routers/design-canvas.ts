/**
 * `design.canvas*`: the screen canvas (src/shared/design-canvas, src/main/lib/design/canvas-store.ts). Reads are plain like
 * `design.get`; `canvasBoardSave` is owner-only like every design decision: an agent token is refused (agents draw through their own
 * tool in a later phase), and the role map keeps the write with the owner's devices.
 */
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { serializeBoard } from "../../../../shared/design-canvas/format"
import { paintBoard, paintShadow } from "../../design/canvas-paint"
import { measureHtml } from "../../design/canvas-png"
import { measurePage, pageBands } from "../../design/canvas-tool-render"
import { canvasCore, canvasRead, canvasWrite } from "../../design/canvas-core"
import { boardSource } from "../../design/canvas-view-source"
import { forgetReadings } from "../../design/read-cache"
import { NativeError } from "../../native"
import { isUiKitBoard } from "../../../../shared/design-canvas/uikit"
import { importFigmaFile, type FigmaFileLike } from "../../../../shared/design-canvas/figma-import"
import { canvasRevision, mediaOfRefs, placeCanvasBoards, readCanvas, readCanvasShared, writeCanvasBoard, writeCanvasDocument } from "../../design/canvas-store"
import { exclusive } from "../../design/canvas-turn"
import { DesignStoreError, withDesignLock } from "../../design/store"
import { canvasFontCss } from "../../presentations/fonts"
import { publicProcedure, router } from "../index"
import { ownerProcedure, projectId, projectOf, storeError } from "./design-shared"

/** Pictures handed to viewers, newest last; a key holds the canvas revision, so a changed canvas never answers from here. */
type BoardView = { png: string; width: number; height: number; boardWidth: number; boardHeight: number; fullHeight: number }
const boardViews = new Map<string, BoardView>()
let boardViewBytes = 0
const BOARD_VIEW_BYTES = 96 * 1024 * 1024
/** Boards whose bands are being drawn right now: a viewer asks for all bands at once, they are drawn from one layout. */
const bandJobs = new Map<string, { done: Promise<void>; waiting: Map<number, Array<() => void>> }>()
function keepView(key: string, view: BoardView): void {
  if (!boardViews.has(key)) boardViewBytes += view.png.length
  boardViews.set(key, view)
  for (const [old, value] of boardViews) { if (boardViewBytes <= BOARD_VIEW_BYTES || old === key) break; boardViews.delete(old); boardViewBytes -= value.png.length }
}
/** Phone or computer: the device key of the board, else its width. */
const deviceOf = (dev: string | undefined, width: number): "phone" | "desktop" | null =>
  dev?.startsWith("m") ? "phone" : dev ? "desktop" : width >= 700 ? "desktop" : width > 0 ? "phone" : null

const pageDir = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/)
const boardId = z.string().regex(/^[A-Za-z0-9_.:;~-]{1,120}$/)

async function docHere(root: string, known: Record<string, string> | undefined) {
  const { rev, loaded } = await readCanvasShared(root)
  const files = new Map(loaded.files.map((f) => [f.id, f] as const))
  const entries = loaded.doc.boards.map((b) => ({ b, f: files.get(b.header.id) }))
  return {
    rev,
    index: loaded.doc.index,
    variables: loaded.doc.variables,
    components: loaded.doc.components,
    styles: loaded.doc.styles,
    paths: entries.map(({ f, b }) => f?.path ?? b.header.id),
    boards: entries.filter(({ f }) => !f || known?.[f.path] !== f.key).map(({ b, f }) => ({ id: b.header.id, page: b.header.page, path: f?.path ?? b.header.id, key: f?.key ?? "", text: serializeBoard(b), v1: f?.v1 ?? false })),
    gaps: loaded.gaps,
  }
}

async function boardsHere(root: string) {
  const { rev, loaded } = await readCanvasShared(root)
  const keys = new Map(loaded.files.map((f) => [f.id, f.key] as const))
  const boards = loaded.doc.boards.map((b) => {
    const root = b.nodes[0]
    return {
      id: b.header.id, name: b.header.name, page: b.header.page, kit: isUiKitBoard(b),
      width: Math.round(root?.w ?? 0), height: Math.round(root?.h ?? 0),
      device: deviceOf(b.header.dev, Math.round(root?.w ?? 0)),
      status: b.header.status ?? "draft", key: keys.get(b.header.id) ?? "",
      x: b.header.x, y: b.header.y,
    }
  })
  const used = new Set(boards.map((b) => b.page))
  return { rev, pages: loaded.doc.index.pages.filter((p) => used.has(p.id)).map((p) => ({ id: p.id, name: p.name })), boards }
}

type ImportInput = { json: string; fileKey?: string; replace: boolean }

function figmaFile(json: string): FigmaFileLike {
  try {
    const raw = JSON.parse(json) as { document?: { type?: unknown; children?: unknown } }
    if (!raw || typeof raw !== "object" || !raw.document || typeof raw.document !== "object") throw new Error("no `document`")
    return raw as FigmaFileLike
  } catch (error) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `This is not a Figma file JSON: ${error instanceof Error ? error.message : "unreadable"}` })
  }
}

/** One step: whether there are boards is read and the document written in one turn. */
const importHere = (root: string, input: ImportInput) => withDesignLock(root, () => importLocked(root, input))

async function importLocked(root: string, input: ImportInput) {
  const file = figmaFile(input.json)
  const existing = await readCanvas(root)
  if (existing.doc.boards.length > 0 && !input.replace) throw new TRPCError({ code: "CONFLICT", message: "The canvas already has boards: importing again would replace them. Pass replace to confirm." })
  const { doc, report } = importFigmaFile(file, { fileKey: input.fileKey, importedAt: new Date().toISOString() })
  if (doc.boards.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: "The file has no frames to import" })
  const written = await writeCanvasDocument(root, doc, { replace: input.replace })
  return { boards: written.boards, skipped: written.skipped, removed: written.removed, nodes: report.nodes, issues: report.issues.length, images: report.imageRefs.length, fontsSubstituted: report.fonts.substituted, unsupported: report.unsupported.length, truncated: report.truncated }
}

/** `importHere` in the sidecar: the file's text goes over as it is, neither parsed nor checked here. */
async function importThroughCore(root: string, input: ImportInput): ReturnType<typeof importHere> {
  try {
    const { body } = await canvasCore("canvas.importJson", { root, fileKey: input.fileKey, replace: input.replace, importedAt: new Date().toISOString() }, { body: Buffer.from(input.json), timeoutMs: 5 * 60_000 })
    forgetReadings(root)
    return JSON.parse(body.toString("utf8")) as Awaited<ReturnType<typeof importHere>>
  } catch (error) {
    if (error instanceof NativeError && error.code === "CONFLICT") throw new TRPCError({ code: "CONFLICT", message: error.message })
    if (error instanceof NativeError && (error.code === "NOT_FIGMA" || error.code === "NO_FRAMES")) throw new TRPCError({ code: "BAD_REQUEST", message: error.message })
    // a text that is not JSON: said here, in the words of `JSON.parse`; nothing was written
    if (error instanceof NativeError && error.code === "NOT_JSON") figmaFile(input.json)
    throw error
  }
}

export const designCanvasRouter = router({
  /** A cheap fingerprint of the canvas (file stats, nothing is read): the editor polls this and loads the document only when it changes. */
  canvasRev: publicProcedure.input(z.object({ projectId }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      return await canvasRead("canvas.revision", async () => (await canvasCore<{ rev: string; boards: number }>("canvas.revision", { root: project.path })).value, async () => {
        const r = await canvasRevision(project.path)
        return { rev: r.rev, boards: Object.keys(r.files).filter((k) => k.endsWith(".jsonl")).length }
      }, ["rev"])
    } catch (error) {
      return storeError(error)
    }
  }),

  /**
   * The document of the project's main copy: the index, variables, components, styles and the boards as file text (the editor parses it
   * with the shared parser). `known` is what the caller already holds (board file path to key): only boards whose key differs come
   * back with their text, `paths` lists every board that exists so the caller can drop the others. Images are not here (`canvasMedia`).
   */
  canvasDoc: publicProcedure.input(z.object({ projectId, known: z.record(z.string().max(300), z.string().max(60)).optional() }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      const known = input.known
      // the sidecar's text is this very answer
      return await canvasRead("canvas.doc", async () => JSON.parse((await canvasCore("canvas.doc", { root: project.path, known }, { timeoutMs: 120_000 })).body.toString("utf8")) as Awaited<ReturnType<typeof docHere>>, () => docHere(project.path, known), ["rev"])
    } catch (error) {
      return storeError(error)
    }
  }),

  /** The images (data: URLs) for the given `media/...` refs: the editor asks only for the ones it has not got. */
  canvasMedia: publicProcedure.input(z.object({ projectId, refs: z.array(z.string().max(120)).max(400) }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      return await canvasRead("canvas.media", async () => JSON.parse((await canvasCore("canvas.media", { root: project.path, refs: input.refs })).body.toString("utf8")) as { media: Record<string, string> }, async () => ({ media: await mediaOfRefs(project.path, input.refs) }))
    } catch (error) {
      return storeError(error)
    }
  }),

  /**
   * Owner only: saves one board (canonical form, atomic). Text with any error is refused whole and every error is in the message.
   * Takes a turn with the agents' writes: a call that is drawing would otherwise write its older copy over the saved board.
   */
  canvasBoardSave: ownerProcedure
    .input(z.object({ projectId, page: pageDir, id: boardId, text: z.string().max(2_200_000) }).strict())
    .mutation(async ({ ctx, input }) => {
      const project = projectOf(ctx, input.projectId)
      try {
        return await exclusive(project.path, () => canvasWrite("canvas.writeBoard", async () => {
          const { value, body } = await canvasCore<{ path: string; warnings: number }>("canvas.writeBoard", { root: project.path, page: input.page, id: input.id }, { body: Buffer.from(input.text) })
          forgetReadings(project.path)
          return { path: value.path, text: body.toString("utf8"), warnings: value.warnings }
        }, async () => {
          const done = await writeCanvasBoard(project.path, input.page, input.text, input.id)
          return { path: done.path, text: done.text, warnings: done.warnings.length }
        }))
      } catch (error) {
        if (error instanceof DesignStoreError && error.code === "INVALID") throw new TRPCError({ code: "BAD_REQUEST", message: error.message })
        return storeError(error)
      }
    }),

  /**
   * Owner only: boards get another place on their page, and a section. Kept at once, not with the owner's unsaved edits: it changes no drawing,
   * and it stands in one line with what agents are writing, so neither loses the other's work.
   */
  canvasPlace: ownerProcedure
    .input(z.object({ projectId, moves: z.array(z.object({ id: boardId, x: z.number().finite().min(-1e6).max(1e6), y: z.number().finite().min(-1e6).max(1e6), section: z.string().trim().min(1).max(120).nullable().optional() }).strict()).min(1).max(1000) }).strict())
    .mutation(async ({ ctx, input }) => {
      const project = projectOf(ctx, input.projectId)
      try {
        return await exclusive(project.path, () => placeCanvasBoards(project.path, input.moves))
      } catch (error) {
        return storeError(error)
      }
    }),

  /**
   * Owner only: a Figma file as JSON (the REST `GET /v1/files/:key` body, or what the export plugin writes) becomes the canvas document.
   * No network and no token here: the file is what the owner hands in. A canvas that already has boards is not replaced unless
   * `replace` says so (the three-way merge of a re-import is a later phase and must not lose what Gora added).
   */
  canvasImportJson: ownerProcedure
    .input(z.object({ projectId, json: z.string().min(2).max(24_000_000), fileKey: z.string().max(60).optional(), replace: z.boolean().default(false) }).strict())
    .mutation(async ({ ctx, input }) => {
      const project = projectOf(ctx, input.projectId)
      try {
        return await exclusive(project.path, () => canvasWrite("canvas.importJson", () => importThroughCore(project.path, input), () => importHere(project.path, input)))
      } catch (error) {
        if (error instanceof TRPCError) throw error
        return storeError(error)
      }
    }),

  /**
   * The boards without their content, for a viewer that only shows pictures (the phone): the pages, and for each board its name,
   * page, size, status and a key that changes when its file does. Pictures come from `canvasView`.
   */
  canvasBoards: publicProcedure.input(z.object({ projectId }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      return await canvasRead("canvas.boardList", async () => JSON.parse((await canvasCore("canvas.boardList", { root: project.path })).body.toString("utf8")) as Awaited<ReturnType<typeof boardsHere>>, () => boardsHere(project.path), ["rev"])
    } catch (error) {
      return storeError(error)
    }
  }),

  /**
   * A picture of one board sized for a screen: at most `maxWidth` pixels wide and `maxHeight` tall (a phone cannot show a bitmap of
   * any size). `fit: "contain"` shrinks the whole board into that box; `fit: "top"` keeps the width and shows the top of the board,
   * which is what a thumbnail in a list needs. Drawn by the warm browser of the canvas tool; the answer is kept until the canvas
   * changes, so a list of thumbnails is cheap the second time.
   */
  canvasView: publicProcedure
    .input(z.object({ projectId, id: boardId, theme: z.enum(["light", "dark"]).default("light"), maxWidth: z.number().int().min(80).max(2400).default(1080), maxHeight: z.number().int().min(80).max(8000).default(4096), fit: z.enum(["contain", "top", "slice"]).default("contain"), top: z.number().int().min(0).max(400_000).default(0) }).strict())
    .query(async ({ ctx, input }) => {
      const project = projectOf(ctx, input.projectId)
      try {
        const source = await boardSource(project.path, input.id, input.theme)
        const rev = source.rev
        const cacheKey = [project.path, rev, input.id, input.theme, input.maxWidth, input.maxHeight, input.fit, input.top].join("|")
        const kept = boardViews.get(cacheKey)
        if (kept) { boardViews.delete(cacheKey); boardViews.set(cacheKey, kept); return kept }
        const board = await source.board()
        if (!board) throw new TRPCError({ code: "NOT_FOUND", message: "No such board" })
        const w = Math.max(1, board.w ?? 390)
        // "top" and "slice" keep the width and cut a band: a thumbnail shows the top, a viewer asks band after band, so a board of
        // any height is shown sharp. "contain" shrinks the whole board into the box.
        const banded = input.fit !== "contain"
        const fit = (h: number) => Math.max(0.1, Math.min(input.fit === "slice" ? 4 : 3, input.maxWidth / w, !banded && h > 0 ? input.maxHeight / h : 4))
        let scale = fit(board.h ?? 0)
        const painted = { root: project.path, id: input.id, theme: input.theme }
        if (input.fit === "slice") {
          // every band of the board from one layout; whoever asks first starts it, the others wait for their own band
          const base = [project.path, rev, input.id, input.theme, input.maxWidth, input.maxHeight, "slice"].join("|")
          const keyOf = (index: number) => `${base}|${index * input.maxHeight}`
          // a band is a whole number of canvas units; the picture's height is told so that the viewer counts the same bands
          const unit = Math.max(1, Math.floor(input.maxHeight / scale))
          if (!Number.isInteger(input.top / input.maxHeight)) throw new TRPCError({ code: "BAD_REQUEST", message: "top is a multiple of maxHeight" })
          let job = bandJobs.get(base)
          if (!job) {
            const waiting = new Map<number, Array<() => void>>()
            const wake = (index: number) => { for (const go of waiting.get(index) ?? []) go(); waiting.delete(index) }
            const give = (index: number, b: { png: Buffer; width: number; total: number }): void => {
              const count = Math.ceil(b.total / unit), last = Math.max(1, Math.round((b.total - (count - 1) * unit) * input.maxHeight / unit))
              keepView(keyOf(index), { png: `data:image/png;base64,${b.png.toString("base64")}`, width: Math.round(b.width * scale), height: index < count - 1 ? input.maxHeight : last, boardWidth: b.width, boardHeight: b.total, fullHeight: (count - 1) * input.maxHeight + last })
              wake(index)
            }
            const inBrowser = async (): Promise<void> => {
              const page = await board.page(), started = performance.now()
              await pageBands(page, scale, unit, (index, b) => {
                if (index === 0) paintShadow({ ...painted, scale, band: { top: 0, height: unit } }, b.png, performance.now() - started)
                give(index, b)
              })
            }
            const done = paintBoard({ ...painted, scale, bandHeight: unit })
              .then((drawn) => (drawn ? drawn.parts.forEach((part, index) => give(index, { png: part.png, width: drawn.width, total: drawn.total })) : inBrowser()))
              .finally(() => { bandJobs.delete(base); for (const index of [...waiting.keys()]) wake(index) })
            job = { done, waiting }
            bandJobs.set(base, job)
            done.catch(() => undefined)
          }
          const own = job, index = input.top / input.maxHeight
          if (!boardViews.has(cacheKey)) await Promise.race([own.done, new Promise<void>((resolve) => { own.waiting.set(index, [...(own.waiting.get(index) ?? []), resolve]) })])
          const band = boardViews.get(cacheKey)
          if (band) return band
          await own.done   // the drawing failed: its error is the answer
          throw new TRPCError({ code: "NOT_FOUND", message: "The board has no band there" })
        }
        const band = () => (banded ? { band: { top: Math.floor(input.top / scale), height: Math.ceil(input.maxHeight / scale) } } : {})
        // once the painter passes a board on, it is the browser's for this answer
        let page: Awaited<ReturnType<typeof board.page>> | undefined
        const draw = async (options: { scale: number; band?: { top: number; height: number } }) => {
          const drawn = page ? null : await paintBoard({ ...painted, ...options })
          if (drawn) return { png: drawn.parts[0]!.png, width: drawn.width, height: drawn.parts[0]!.height, total: drawn.total }
          page ??= await board.page()
          const started = performance.now()
          const taken = await measurePage(page, options)
          paintShadow({ ...painted, ...options }, taken.png, performance.now() - started)
          return taken
        }
        let shot = await draw({ scale, ...band() })
        // a board as tall as its content tells its height only once it is drawn
        if (!banded && shot.height * scale > input.maxHeight + 1) { scale = fit(shot.height); shot = await draw({ scale }) }
        const total = shot.total ?? shot.height
        const answer = { png: `data:image/png;base64,${shot.png.toString("base64")}`, width: Math.round(shot.width * scale), height: Math.round(shot.height * scale), boardWidth: shot.width, boardHeight: total, fullHeight: Math.round(total * scale) }
        keepView(cacheKey, answer)
        return answer
      } catch (error) {
        if (error instanceof TRPCError) throw error
        if (error instanceof DesignStoreError) return storeError(error)
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: error instanceof Error ? error.message : "render failed" })
      }
    }),

  /** The server's PNG of a board (headless Chromium, the same drawing as the editor). */
  canvasShot: publicProcedure
    .input(z.object({ projectId, id: boardId, theme: z.enum(["light", "dark"]).default("light") }).strict())
    .query(async ({ ctx, input }) => {
      const project = projectOf(ctx, input.projectId)
      try {
        const source = await boardSource(project.path, input.id, input.theme, true)
        const board = await source.board()
        if (!board) throw new TRPCError({ code: "NOT_FOUND", message: "No such board" })
        const painted = { root: project.path, id: input.id, theme: input.theme, all: true, stored: true }
        const drawn = await paintBoard(painted)
        if (drawn) return { png: `data:image/png;base64,${drawn.parts[0]!.png.toString("base64")}` }
        const page = await board.page(), started = performance.now()
        const { png } = await measureHtml(page.html, { width: page.width, height: Math.max(1, Math.round(page.h ?? 1)) })
        paintShadow(painted, png, performance.now() - started)
        return { png: `data:image/png;base64,${png.toString("base64")}` }
      } catch (error) {
        if (error instanceof TRPCError) throw error
        if (error instanceof DesignStoreError) return storeError(error)
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: error instanceof Error ? error.message : "render failed" })
      }
    }),

  /** The `@font-face` text of the embedded font: the editor loads it so it measures text exactly like the server PNG. */
  canvasFontCss: publicProcedure.query(() => ({ css: canvasFontCss() })),
})
