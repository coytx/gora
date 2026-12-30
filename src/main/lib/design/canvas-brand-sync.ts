/**
 * The brand into the canvas: after `set_brand` the colours, spacing steps, radii and fonts of `brand.json` are written into the canvas's
 * `variables.json` (the collection `Brand`), so `$accent`, `pad=m` and `r=l` on a board follow the brand. Best effort: a project without a
 * canvas is left alone, and a brand that cannot be read gives nothing. Light and dark both. The pure mapping is `shared/design-canvas/brand-bridge`.
 */
import { applyBrandToVariables, type BridgeBrand } from "../../../shared/design-canvas/brand-bridge"
import { CANVAS_DIR, CANVAS_LIMITS, serializeVariables } from "../../../shared/design-canvas/format"
import { readCanvasVariables } from "./canvas-store"
import { withDesignLock, writeDesignAtomic } from "./store"

export interface BrandSyncResult { synced: boolean; variables?: number; reason?: string }

/** Writes the brand's variables into the canvas of `root`. */
export async function syncBrandToCanvas(root: string, brand: BridgeBrand | null | undefined): Promise<BrandSyncResult> {
  if (!brand) return { synced: false, reason: "no brand" }
  try {
    // read, change and write in one step
    return await withDesignLock(root, async () => {
      const variables = await readCanvasVariables(root)
      if (!variables) return { synced: false, reason: "the project has no canvas yet" }
      const next = applyBrandToVariables(variables, brand)
      const text = serializeVariables(next)
      if (text === serializeVariables(variables)) return { synced: true, variables: next.collections[0]?.variables.length ?? 0 }
      await writeDesignAtomic(root, `${CANVAS_DIR}/variables.json`, text, CANVAS_LIMITS.metaBytes)
      return { synced: true, variables: next.collections.find((c) => c.id === "gora:brand")?.variables.length ?? 0 }
    })
  } catch (e) {
    return { synced: false, reason: e instanceof Error ? e.message : String(e) }
  }
}
