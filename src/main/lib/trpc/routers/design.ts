/**
 * `design.*`: the owner's side of the design layer (src/main/lib/design/). `get` is the loaded design with stage statuses,
 * `approve` / `unapprove` record the owner's approval of a stage as a content hash. Approval is owner-only on every path in:
 * the agent `design` tool has no such action, an agent token is refused here and is outside every scope, and the role map
 * keeps both writes with the owner's devices.
 */
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { approveStage, revokeStage } from "../../design/approval"
import { designRoute } from "../../design/native"
import { revAnswer } from "../../design/read-cache"
import { snapshotOf } from "../../design/snapshot"
import { readDesignModel, readDesignModelShared } from "../../design/store"
import { mergeRouters, publicProcedure, router } from "../index"
import { designCanvasRouter } from "./design-canvas"
import { designProviderRouter } from "./design-provider"
import { designCanvasLinksRouter } from "./design-canvas-links"
import { designDirectionRouter } from "./design-direction"
import { designLinksRouter } from "./design-links"
import { designPipelineRouter } from "./design-pipeline"
import { designScanRouter } from "./design-scan"
import { ownerProcedure, projectId, projectOf, requireEnabled, stage, storeError } from "./design-shared"

const designCoreRouter = router({
  /** The design of the project's main copy: counts, stage statuses (approved / proposed), claims, gaps. No file text. */
  get: publicProcedure.input(z.object({ projectId, revOnly: z.boolean().optional() }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      return await designRoute(
        { method: "get", write: false, project, params: { revOnly: input.revOnly } },
        async () => revAnswer(snapshotOf(await readDesignModelShared(project.path), input.projectId, Date.now()), input.revOnly),
      )
    } catch (error) {
      return storeError(error)
    }
  }),

  /** Owner only: approves the stage as the files are now. Any later edit makes it «предложено» again. */
  approve: ownerProcedure.input(z.object({ projectId, stage }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    let result: ReturnType<typeof approveStage>
    try {
      result = await designRoute<ReturnType<typeof approveStage>>(
        { method: "approve", write: true, project, params: { stage: input.stage } },
        async () => approveStage(input.projectId, input.stage, await readDesignModel(project.path), Date.now()),
      )
    } catch (error) {
      return storeError(error)
    }
    if (!result.ok) throw new TRPCError({ code: "PRECONDITION_FAILED", message: result.error })
    return { stage: input.stage, hash: result.hash, approvals: result.approvals }
  }),

  /** Owner only: takes the approval back. Touches no file. */
  unapprove: ownerProcedure.input(z.object({ projectId, stage }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return { stage: input.stage, approvals: revokeStage(input.projectId, input.stage) }
  }),
})

/**
 * The `design` router: the owner's core procedures above plus one sub-router per concern. Each sub-router lives in its own
 * file and is merged on its own line below, so a task that adds procedures edits only its own file.
 */
export const designRouter = mergeRouters(
  designCoreRouter,
  designScanRouter,
  designDirectionRouter,
  designLinksRouter,
  designPipelineRouter,
  designCanvasRouter,
  designCanvasLinksRouter,
  designProviderRouter,
)
