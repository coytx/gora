/**
 * `design.links`: the «Связи» layer: screen → request → table (src/shared/design-links.ts, src/main/lib/design/links.ts). A plain read
 * like `design.get`: it works with the structure switch off (the requests are then simply not judged) and writes nothing.
 */
import { z } from "zod"
import { buildLinks } from "../../design/links"
import { designRoute } from "../../design/native"
import { designKeys, loadScan } from "../../design/profile-store"
import { remember, revAnswer, revOf } from "../../design/read-cache"
import { readDesignModelShared, type LoadedDesign } from "../../design/store"
import { get as kvGet } from "../../db/kv"
import type { DesignLinksWire } from "../../../../shared/design-links"
import { buildMapFor, buildStructureView } from "../../structure/view"
import { publicProcedure, router } from "../index"
import { projectId, projectOf, storeError } from "./design-shared"

const built = new Map<string, { loaded: LoadedDesign; inputs: string; links: DesignLinksWire }>()

export const designLinksRouter = router({
  /** The links of the project's main copy: screens, requests, tables, the edges between them and the holes. No file text. */
  links: publicProcedure.input(z.object({ projectId, revOnly: z.boolean().optional() }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    const typescript = async () => {
      const loaded = await readDesignModelShared(project.path)
      const view = buildStructureView(input.projectId)
      const map = view.enabled ? buildMapFor(input.projectId) : null
      const inputs = `${revOf(view)}|${map ? revOf(map) : ""}|${kvGet(designKeys.scan(input.projectId)) ?? ""}`
      let hit = built.get(input.projectId)
      if (hit?.loaded !== loaded || hit.inputs !== inputs) hit = { loaded, inputs, links: buildLinks(loaded, { view, map, scan: loadScan(input.projectId) }) }
      return revAnswer(remember(built, input.projectId, hit, 8).links, input.revOnly)
    }
    try {
      return await designRoute({ method: "links", write: false, project, params: { revOnly: input.revOnly } }, typescript)
    } catch (error) {
      return storeError(error)
    }
  }),
})
