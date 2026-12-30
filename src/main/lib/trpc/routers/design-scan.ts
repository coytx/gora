/** `design.scan`: the last code scan against the design (the contract is src/shared/design-scan.ts). `design.rescan` runs one. */
import { z } from "zod"
import { designRoute, withoutRunTimes } from "../../design/native"
import { loadScan } from "../../design/profile-store"
import { refreshScan } from "../../design/scan/service"
import { readDesignModel } from "../../design/store"
import { publicProcedure, router } from "../index"
import { projectId, projectOf, requireEnabled, storeError } from "./design-shared"

export const designScanRouter = router({
  /**
   * The last code scan against the design, or the empty one. A plain read like `get`; works with the structure switch off.
   * Without `branch` it is the scan of the project's main copy; with it, the scan a working copy on that branch stored.
   */
  scan: publicProcedure.input(z.object({ projectId, branch: z.string().min(1).max(120).optional() }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    return loadScan(input.projectId, undefined, input.branch)
  }),

  /**
   * Scans the project's main copy now and stores the result (the same scan the agent's `refresh` runs). Reads files and writes only the
   * stored scan, which is derived data; needs the structure switch on like every design write.
   */
  rescan: publicProcedure.input(z.object({ projectId }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    try {
      // the scan is derived data: a run that was interrupted may simply be made again
      return await designRoute({ method: "rescan", write: false, project, comparable: withoutRunTimes }, async () => {
        const loaded = await readDesignModel(project.path)
        return (await refreshScan({ projectId: input.projectId, root: project.path, projectPath: project.path }, loaded)).scan
      })
    } catch (error) {
      return storeError(error)
    }
  }),
})
