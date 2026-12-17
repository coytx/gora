/**
 * `design.canvas*`: the screen canvas (src/shared/design-canvas, src/main/lib/design/canvas-store.ts). Reads are plain like
 * `design.get`; `canvasBoardSave` is owner-only like every design decision: an agent token is refused (agents draw through their own
 * tool in a later phase), and the role map keeps the write with the owner's devices.
 */
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { serializeBoard } from "../../../../shared/design-canvas/format"
import { renderBoardPng } from "../../design/canvas-png"
import { importFigmaFile, type FigmaFileLike } from "../../../../shared/design-canvas/figma-import"
import { canvasRevision, mediaOfBoards, mediaOfRefs, readCanvas, writeCanvasBoard, writeCanvasDocument } from "../../design/canvas-store"
import { DesignStoreError } from "../../design/store"
import { canvasFontCss } from "../../presentations/fonts"
import { projectFonts } from "../../design/figma-fonts"
import { publicProcedure, router } from "../index"
import { ownerProcedure, projectId, projectOf, storeError } from "./design-shared"

const pageDir = z.string().regex(/^[A-Za-z0-9._-]{1,80}$/)
const boardId = z.string().regex(/^[A-Za-z0-9_.:;~-]{1,120}$/)

export const designCanvasRouter = router({
  /** A cheap fingerprint of the canvas (file stats, nothing is read): the editor polls this and loads the document only when it changes. */
  canvasRev: publicProcedure.input(z.object({ projectId }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      const r = await canvasRevision(project.path)
      return { rev: r.rev, boards: Object.keys(r.files).filter((k) => k.endsWith(".jsonl")).length }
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
      const loaded = await readCanvas(project.path)
      const files = new Map(loaded.files.map((f) => [f.id, f] as const))
      const entries = loaded.doc.boards.map((b) => ({ b, f: files.get(b.header.id) }))
      return {
        rev: (await canvasRevision(project.path)).rev,
        index: loaded.doc.index,
        variables: loaded.doc.variables,
        components: loaded.doc.components,
        styles: loaded.doc.styles,
        paths: entries.map(({ f, b }) => f?.path ?? b.header.id),
        boards: entries.filter(({ f }) => !f || input.known?.[f.path] !== f.key).map(({ b, f }) => ({ id: b.header.id, page: b.header.page, path: f?.path ?? b.header.id, key: f?.key ?? "", text: serializeBoard(b), v1: f?.v1 ?? false })),
        gaps: loaded.gaps,
      }
    } catch (error) {
      return storeError(error)
    }
  }),

  /** The images (data: URLs) for the given `media/...` refs: the editor asks only for the ones it has not got. */
  canvasMedia: publicProcedure.input(z.object({ projectId, refs: z.array(z.string().max(120)).max(400) }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      return { media: await mediaOfRefs(project.path, input.refs) }
    } catch (error) {
      return storeError(error)
    }
  }),

  /** Owner only: saves one board (canonical form, atomic). Text with any error is refused whole and every error is in the message. */
  canvasBoardSave: ownerProcedure
    .input(z.object({ projectId, page: pageDir, id: boardId, text: z.string().max(2_200_000) }).strict())
    .mutation(async ({ ctx, input }) => {
      const project = projectOf(ctx, input.projectId)
      try {
        const done = await writeCanvasBoard(project.path, input.page, input.text, input.id)
        return { path: done.path, text: done.text, warnings: done.warnings.length }
      } catch (error) {
        if (error instanceof DesignStoreError && error.code === "INVALID") throw new TRPCError({ code: "BAD_REQUEST", message: error.message })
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
      let file: FigmaFileLike
      try {
        const raw = JSON.parse(input.json) as { document?: { type?: unknown; children?: unknown } }
        if (!raw || typeof raw !== "object" || !raw.document || typeof raw.document !== "object") throw new Error("no `document`")
        file = raw as FigmaFileLike
      } catch (error) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `This is not a Figma file JSON: ${error instanceof Error ? error.message : "unreadable"}` })
      }
      try {
        const existing = await readCanvas(project.path)
        if (existing.doc.boards.length > 0 && !input.replace) throw new TRPCError({ code: "CONFLICT", message: "The canvas already has boards: importing again would replace them. Pass replace to confirm." })
        const { doc, report } = importFigmaFile(file, { fileKey: input.fileKey, importedAt: new Date().toISOString() })
        if (doc.boards.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: "The file has no frames to import" })
        const written = await writeCanvasDocument(project.path, doc, { replace: input.replace })
        return { boards: written.boards, skipped: written.skipped, removed: written.removed, nodes: report.nodes, issues: report.issues.length, images: report.imageRefs.length, fontsSubstituted: report.fonts.substituted, unsupported: report.unsupported.length, truncated: report.truncated }
      } catch (error) {
        if (error instanceof TRPCError) throw error
        return storeError(error)
      }
    }),

  /** The server's PNG of a board (headless Chromium, the same drawing as the editor). */
  canvasShot: publicProcedure
    .input(z.object({ projectId, id: boardId, theme: z.enum(["light", "dark"]).default("light") }).strict())
    .query(async ({ ctx, input }) => {
      const project = projectOf(ctx, input.projectId)
      try {
        const loaded = await readCanvas(project.path)
        const board = loaded.doc.boards.find((b) => b.header.id === input.id)
        if (!board) throw new TRPCError({ code: "NOT_FOUND", message: "No such board" })
        const media = await mediaOfBoards(project.path, loaded.doc.boards)
        const pf = await projectFonts(project.path)
        const png = await renderBoardPng(board, { theme: input.theme, doc: loaded.doc, media: (src) => media[src], fonts: pf.families, extraFontCss: pf.css })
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
