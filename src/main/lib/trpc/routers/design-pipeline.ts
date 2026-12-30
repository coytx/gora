/**
 * `design.*` procedures of the layout pipeline: tasks from approved screens, shots, acceptance, impact. The owner's writes
 * (buildMissing, acceptScreen, unacceptScreen, noteScreen) are owner-only in the router and in the role map, and outside every agent scope;
 * the reads are plain project reads. Shot pictures are never sent here: a shot carries `gora-asset://<id>`, which the renderer loads through the
 * authenticated /assets/:id the rest of the app uses. The pipeline status of every screen is part of `design.get` (`pipeline`).
 */
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { modelOf } from "../../design/checks"
import { designRoute } from "../../design/native"
import { acceptScreenNow, commentScreenNow, unacceptScreenNow } from "../../design/pipeline/accept"
import { impactTaskEntries, runPlanBuild } from "../../design/pipeline/build"
import { computeImpact } from "../../design/pipeline/impact"
import { loadPipelineState, notesOf } from "../../design/pipeline/state"
import { shotsOfScreenLive } from "../../design/shots"
import { readDesignModel } from "../../design/store"
import { shotUrl, PIPELINE_LIMITS } from "../../../../shared/design-pipeline"
import { screenRefSchema } from "../../../../shared/design"
import { buildStructureView } from "../../structure/view"
import { publicProcedure, router } from "../index"
import { ownerProcedure, projectId, projectOf, requireEnabled, storeError } from "./design-shared"

const screen = screenRefSchema
const failed = (code: "NOT_FOUND" | "PRECONDITION_FAILED", message: string): never => { throw new TRPCError({ code, message }) }

export const designPipelineRouter = router({
  /**
   * Owner only. What «Собрать недостающее» would do (dryRun, the default) or does (dryRun: false): the tasks for the approved screens that
   * have no code, the base task before them and the server tasks they wait for. Each task has a key, so a second call makes nothing twice.
   */
  buildMissing: ownerProcedure.input(z.object({
    projectId, dryRun: z.boolean().default(true), withServer: z.boolean().optional(), screens: z.array(screen).max(100).optional(),
  }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    try {
      return await designRoute(
        { method: "buildMissing", write: !input.dryRun, project, params: { create: !input.dryRun, withServer: input.withServer !== false, screens: input.screens ?? [] } },
        async () => runPlanBuild({
          projectId: input.projectId, root: project.path, projectPath: project.path, loaded: await readDesignModel(project.path), create: !input.dryRun,
          withServer: input.withServer, ...(input.screens?.length ? { only: input.screens } : {}),
        }),
      )
    } catch (error) {
      return storeError(error)
    }
  }),

  /** Owner only: accept a built screen as it is now (its file and its pictures). A later edit or a newer picture ends it. */
  acceptScreen: ownerProcedure.input(z.object({
    projectId, screen, comment: z.string().trim().max(PIPELINE_LIMITS.noteText).optional(), withoutShots: z.boolean().optional(),
    seenShotIds: z.array(z.string().max(48)).max(PIPELINE_LIMITS.shotsPerScreen).optional(),
  }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    try {
      const out = await designRoute<ReturnType<typeof acceptScreenNow>>(
        { method: "screen", write: true, project, params: { ...input, op: "accept" } },
        async () => acceptScreenNow({ ...input, loaded: await readDesignModel(project.path), now: Date.now() }),
      )
      if (!out.ok) return failed(out.code === "no-screen" ? "NOT_FOUND" : "PRECONDITION_FAILED", out.message)
      return { acceptance: out.acceptance, screen: out.view }
    } catch (error) {
      return storeError(error)
    }
  }),

  /** Owner only: take the acceptance back; the comment (what to fix) stays on the screen's card. */
  unacceptScreen: ownerProcedure.input(z.object({ projectId, screen, comment: z.string().trim().max(PIPELINE_LIMITS.noteText).optional() }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    try {
      const out = await designRoute<ReturnType<typeof unacceptScreenNow>>(
        { method: "screen", write: true, project, params: { ...input, op: "unaccept" } },
        async () => unacceptScreenNow({ ...input, loaded: await readDesignModel(project.path), now: Date.now() }),
      )
      if (!out.ok) return failed("NOT_FOUND", out.message)
      return { wasAccepted: out.wasAccepted, screen: out.view }
    } catch (error) {
      return storeError(error)
    }
  }),

  /** Owner only: a comment on a screen's card; the acceptance stays as it is. Agents read it with design get. */
  noteScreen: ownerProcedure.input(z.object({ projectId, screen, text: z.string().trim().min(1).max(PIPELINE_LIMITS.noteText) }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    try {
      const out = await designRoute<ReturnType<typeof commentScreenNow>>(
        { method: "screen", write: true, project, params: { screen: input.screen, comment: input.text, op: "note" } },
        async () => commentScreenNow({ ...input, loaded: await readDesignModel(project.path), now: Date.now() }),
      )
      if (!out.ok) return failed("NOT_FOUND", out.message)
      return { note: out.note }
    } catch (error) {
      return storeError(error)
    }
  }),

  /** The pictures attached to a screen, newest first (a reference whose file vanished is dropped here). `url` is a `gora-asset://` address. */
  screenShots: publicProcedure.input(z.object({ projectId, screen }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    return shotsOfScreenLive(input.projectId, input.screen).map((s) => ({
      id: s.id, state: s.state, viewport: s.viewport, theme: s.theme, url: shotUrl(s), bytes: s.bytes, mime: s.mime, at: s.at,
    }))
  }),

  /** Every note on a screen's card, oldest first. */
  screenNotes: publicProcedure.input(z.object({ projectId, screen }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    return notesOf(loadPipelineState(input.projectId), input.screen)
  }),

  /** What a change to a request, table, column, token, component, screen, action, journey or process touches (grouped, transitive, cycle safe). */
  impact: publicProcedure.input(z.object({ projectId, key: z.string().trim().min(1).max(400) }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      const out = await designRoute<ReturnType<typeof computeImpact>>({ method: "impact", write: false, project, params: { key: input.key } }, async () => {
        const loaded = await readDesignModel(project.path)
        let view: ReturnType<typeof buildStructureView> | null = null
        try {
          view = buildStructureView(input.projectId)
        } catch { view = null }
        const tasks = await impactTaskEntries(input.projectId, view).catch(() => [])
        return computeImpact(input.key, { model: modelOf(loaded), view, tasks })
      })
      if (!out.ok) throw new TRPCError({ code: "BAD_REQUEST", message: out.error })
      return out
    } catch (error) {
      if (error instanceof TRPCError) throw error
      return storeError(error)
    }
  }),
})
