/**
 * `verify.*`: the «Проверки» view's server half. Read-only over the verification ledger (src/main/lib/verify/): `overview`
 * is one row per check, `evidenceTail` the end of a run's log (by run id, never by path), `suggest` a draft
 * .gora/checks.yaml. `invalidate` forgets cached passes, `rerun` runs a defined check once more, ignoring its cache.
 */
import { TRPCError } from "@trpc/server"
import { eq } from "drizzle-orm"
import { z } from "zod"
import { assertDevicePath } from "../../device-file-scope"
import { chats, getDatabase, projects } from "../../db"
import { getRuntime } from "../../../runtime"
import { canSeeProject, viewerOf } from "../../project-visibility"
import { buildOverview, readEvidenceTail } from "../../verify/overview"
import { executeVerify } from "../../verify/service"
import { suggestChecks } from "../../verify/suggest"
import { repoInfo } from "../../verify/service"
import { publicProcedure, router, type Context } from "../index"

const owner = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity?.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: "Owner only" })
  return next()
})

const chatId = z.string().min(1).max(200)

function projectOf(ctx: Context, chat: string) {
  const row = getDatabase().select({ projectId: chats.projectId }).from(chats).where(eq(chats.id, chat)).get()
  const project = row ? getDatabase().select({ id: projects.id, path: projects.path }).from(projects).where(eq(projects.id, row.projectId)).get() : null
  if (!project || !canSeeProject(viewerOf(ctx), project.id)) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" })
  assertDevicePath(ctx, project.path)
  return project
}

const profileRoot = () => getRuntime().host.paths.profileRoot

export const verifyRouter = router({
  overview: owner.input(z.object({ chatId }).strict()).query(({ ctx, input }) => {
    const project = projectOf(ctx, input.chatId)
    return buildOverview(profileRoot(), project.id, project.path ?? null)
  }),
  evidenceTail: owner.input(z.object({ chatId, runId: z.string().min(1).max(100) }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.chatId)
    return { text: await readEvidenceTail(profileRoot(), project.id, project.path ?? null, input.runId) }
  }),
  suggest: owner.input(z.object({ chatId }).strict()).query(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.chatId)
    const info = project.path ? await repoInfo(project.path) : null
    return info ? suggestChecks(info.root) : { yaml: "", detected: [] as string[] }
  }),
  invalidate: owner.input(z.object({ chatId, checkIds: z.array(z.string().max(80)).max(50) }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.chatId)
    if (!project.path) return { ok: false }
    await executeVerify({ action: "invalidate", checks: input.checkIds }, { cwd: project.path, chatId: "", projectId: project.id, profileRoot: profileRoot() })
    return { ok: true }
  }),
  rerun: owner.input(z.object({ chatId, checkId: z.string().min(1).max(80) }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.chatId)
    if (!project.path) return { ok: false }
    const out = await executeVerify({ checks: [input.checkId], force: true }, { cwd: project.path, chatId: "", projectId: project.id, profileRoot: profileRoot() })
    return { ok: out.ok !== false, passed: out.passed === true }
  }),
})
