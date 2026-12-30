/**
 * `design.*` procedures of the «Интерфейс» layer's brand and screens views: the read of the one brand with its history of replaced
 * brands and its components (names and states), and the reads of the screens (compact for the map, whole for the detail panel).
 * There is no choice to make: the brand is written by the agent (`set_brand`), the owner approves or takes the approval back with the core
 * router's `approve` / `unapprove`, and asks for a change or a new brand in words, in the project's chat.
 */
import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { screensViewOf } from "../../../../shared/design-screens-view"
import { approveStage } from "../../design/approval"
import { editBrandColor, type BrandColorEdit } from "../../design/brand-colors"
import { historyNewestFirst } from "../../design/direction"
import { designRoute, inDesignTurn, loadDesignModel } from "../../design/native"
import { thumbnailsFor } from "../../design/shots"
import { buildDesignSnapshot } from "../../design/snapshot"
import { readDesignModel } from "../../design/store"
import { publicProcedure, router } from "../index"
import { ownerProcedure, projectId, projectOf, requireEnabled, storeError } from "./design-shared"

const colorName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/i)
const hex = z.string().regex(/^#[0-9a-f]{6}$/i)

/** The owner's own edit of an approved brand does not ask for the approval again. */
function ownerColorEdit(project: { id: string; path: string }, edit: BrandColorEdit) {
  return inDesignTurn(project.path, () => designRoute(
    { method: "brandColor", write: true, project, params: { ...edit } },
    () => colorEditInNode(project.id, project.path, edit),
  ))
}

async function colorEditInNode(id: string, root: string, edit: BrandColorEdit) {
  const approved = (await buildDesignSnapshot({ projectId: id, root })).snapshot.stages.brand.status === "approved"
  const result = await editBrandColor(root, edit)
  if (approved) approveStage(id, "brand", await readDesignModel(root), Date.now())
  return { name: result.name }
}

export const designDirectionRouter = router({
  /** The one brand, the history of replaced brands (newest first, at most five) and the brand's components. A plain read like `get`. */
  brand: publicProcedure.input(z.object({ projectId }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      const loaded = await loadDesignModel(project)
      return {
        brand: loaded.brand,
        history: historyNewestFirst(loaded.brandOptions),
        components: loaded.components.map((c) => ({ key: c.key, name: c.name ?? c.key.replace(/^component:/, ""), purpose: c.purpose, states: c.states.map((s) => s.id) })),
      }
    } catch (error) {
      return storeError(error)
    }
  }),

  /** The owner sets one colour of the brand (of the palette, or an own one) or takes an own one away; the canvas is repainted with it. */
  brandColor: ownerProcedure.input(z.object({ projectId, name: colorName, light: hex, dark: hex }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    try { return await ownerColorEdit(project, { name: input.name, light: input.light, dark: input.dark }) } catch (error) { return storeError(error) }
  }),
  brandColorRemove: ownerProcedure.input(z.object({ projectId, name: colorName }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    try { return await ownerColorEdit(project, { name: input.name, remove: true }) } catch (error) { return storeError(error) }
  }),

  /** The screens as the map needs them: blocks, transitions, journeys, component names. */
  screens: publicProcedure.input(z.object({ projectId }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    try {
      // a screen with pictures of the layout pipeline carries the address of its thumbnail (the map shows it in place of the sketch)
      const view = screensViewOf(await loadDesignModel(project))
      const thumbs = thumbnailsFor(input.projectId)
      return { ...view, screens: view.screens.map((s) => (thumbs.has(s.key) ? { ...s, thumbnail: thumbs.get(s.key) } : s)) }
    } catch (error) {
      return storeError(error)
    }
  }),

  /** One screen in full, with the journeys that pass through it and the components it uses (name and states). */
  screen: publicProcedure.input(z.object({ projectId, key: z.string().min(1).max(300) }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    let loaded
    try {
      loaded = await loadDesignModel(project)
    } catch (error) {
      return storeError(error)
    }
    const screen = loaded.screens.find((s) => s.key === input.key)
    if (!screen) throw new TRPCError({ code: "NOT_FOUND", message: "No such screen" }) // i18n-ignore
    const used = new Set(screen.regions.flatMap((r) => r.uses))
    return {
      screen,
      journeys: loaded.journeys.filter((j) => j.steps.some((st) => st.ref === screen.key || st.ref.startsWith(`${screen.key}@`))).map((j) => ({ key: j.key, name: j.name ?? j.key.replace(/^journey:/, "") })),
      components: loaded.components.filter((c) => used.has(c.key)).map((c) => ({ key: c.key, name: c.name ?? c.key.replace(/^component:/, ""), states: c.states.map((s) => s.id) })),
    }
  }),
})
