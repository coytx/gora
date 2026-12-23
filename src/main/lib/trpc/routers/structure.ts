/**
 * `structure.*`: the «Структура» tab (src/main/lib/structure/). `get` is the merged view, `refresh` reads the code of
 * the project, `approve` is the owner-only approval of the plan (agents have no such action), `requestDraft` readies
 * the main chat so the desktop can ask it for the planned structure.
 */
import { TRPCError } from "@trpc/server"
import { eq } from "drizzle-orm"
import { z } from "zod"
import { assertDevicePath } from "../../device-file-scope"
import { getDatabase, projects } from "../../db"
import { tm } from "../../i18n"
import { ensureProjectChat } from "../../project-orchestrator/repository"
import { approvePlan, discardPlanItems, isStructureEnabled, loadProcesses, ownerEditProcess, removeProcess, setStructureEnabled, unapprovePlan } from "../../structure/kv-store"
import { resetGroups } from "../../structure/groups"
import { autoSeed } from "../../structure/merge-logic"
import { refreshStructure } from "../../structure/refresh"
import { loadSnapshot } from "../../structure/kv-store"
import { buildFlowViewFor, buildMapFor, buildProcessesFor, buildStructureView, draftModeOf } from "../../structure/view"
import { buildMissing, planBuildPreview } from "../../structure/plan-build"
import { defaultBuildDeps } from "../../structure/plan-build-default"
import { revAnswer } from "../../design/read-cache"
import { defaultBranchDeps } from "../../project-branches/default-deps"
import { findBranch, listProjectBranches } from "../../project-branches/list"
import { MAIN_BRANCH_ID } from "../../../../shared/project-branches"
import { publicProcedure, router, type Context } from "../index"
import { scannerGapsProcedures } from "./structure-gaps"

const projectId = z.string().min(1).max(200)
/** The checkout a view is read from: «main» (or none) is the project's main one; another is a branch id of `projectBranches.list`. */
const branch = z.string().min(1).max(80).optional()

function projectOf(ctx: Context, id: string) {
  const project = getDatabase().select({ id: projects.id, path: projects.path }).from(projects).where(eq(projects.id, id)).get()
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: tm("srvMisc.preview.projectNotFound") })
  assertDevicePath(ctx, project.path)
  return project
}

function requireEnabled(id: string) {
  // i18n-ignore
  if (!isStructureEnabled(id)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "The structure map is off for this project" })
}

/** Owner edit of a process; an auto process (no stored row) is promoted into a stored `owner` process first. */
function editProcess(id: string, processId: string, patch: { ownerName?: string; hidden?: boolean }): boolean {
  const stored = loadProcesses(id).processes.some((p) => p.id === processId)
  const seed = stored ? null : autoSeed(buildStructureView(id), processId, tm)
  return ownerEditProcess(id, processId, patch, seed, Date.now())
}

export const structureRouter = router({
  ...scannerGapsProcedures,
  get: publicProcedure.input(z.object({ projectId, branch, revOnly: z.boolean().optional() }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    return revAnswer(buildStructureView(input.projectId, undefined, {}, input.branch), input.revOnly)
  }),

  getMode: publicProcedure.input(z.object({ projectId }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    return { enabled: isStructureEnabled(input.projectId) }
  }),

  setMode: publicProcedure.input(z.object({ projectId, enabled: z.boolean() }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    return { enabled: setStructureEnabled(input.projectId, input.enabled) }
  }),

  refresh: publicProcedure.input(z.object({ projectId, branch }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    if (!input.branch || input.branch === MAIN_BRANCH_ID) return refreshStructure({ projectId: input.projectId, root: project.path, projectPath: project.path })
    // a branch is read in its own folder and kept for that branch's view
    const found = findBranch(await listProjectBranches(input.projectId, defaultBranchDeps()), input.branch)
    // i18n-ignore
    if (!found) return { ok: false as const, code: "FAILED" as const, error: "That branch is not there any more" }
    assertDevicePath(ctx, found.dir)
    return refreshStructure({ projectId: input.projectId, root: found.dir, projectPath: project.path, branch: input.branch })
  }),

  approve: publicProcedure.input(z.object({ projectId }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    const approved = approvePlan(input.projectId)
    // i18n-ignore
    if (!approved) throw new TRPCError({ code: "NOT_FOUND", message: "There is no plan to approve" })
    return approved
  }),

  /** Owner only: takes the approval back (every card is «предложено» again). Touches no code. */
  unapprove: publicProcedure.input(z.object({ projectId }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    const result = unapprovePlan(input.projectId)
    // i18n-ignore
    if (!result) throw new TRPCError({ code: "NOT_FOUND", message: "There is no plan" })
    return result
  }),

  /** What «Поручить агенту построить недостающее» would do: the missing cards by part, capped, and the branch the work starts from. */
  planBuildPreview: publicProcedure.input(z.object({ projectId }).strict()).query(async ({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    const list = await listProjectBranches(input.projectId, defaultBranchDeps())
    const main = findBranch(list, MAIN_BRANCH_ID)
    return planBuildPreview(buildStructureView(input.projectId), main ? { id: main.id, name: main.branch, label: main.label } : null)
  }),

  /** Owner only, explicit: one task per part (at most 12), made through the project's main chat. Needs an approved plan. */
  planBuild: publicProcedure.input(z.object({ projectId, confirm: z.literal(true) }).strict()).mutation(async ({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    const view = buildStructureView(input.projectId)
    // i18n-ignore
    if (!view.plan.exists || view.plan.approvedRev === null) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Approve the plan first" })
    const list = await listProjectBranches(input.projectId, defaultBranchDeps())
    const main = findBranch(list, MAIN_BRANCH_ID)
    // i18n-ignore
    const branchNote = main?.branch ? `The work starts from the project's main branch "${main.branch}".` : "The work starts from the project's main checkout."
    return buildMissing(view, { branchNote, title: (g) => `Build: ${g.label ?? "other"}` }, defaultBuildDeps(input.projectId)) // i18n-ignore
  }),

  discardDraft: publicProcedure.input(z.object({ projectId, keys: z.array(z.string().min(1).max(700)).max(100) }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return { removed: discardPlanItems(input.projectId, input.keys) }
  }),

  flow: publicProcedure.input(z.object({ projectId, key: z.string().min(1).max(700), branch }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return buildFlowViewFor(input.projectId, input.key, undefined, {}, input.branch)
  }),

  map: publicProcedure.input(z.object({ projectId, branch }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return buildMapFor(input.projectId, {}, undefined, input.branch)
  }),

  processes: publicProcedure.input(z.object({ projectId, includeHidden: z.boolean().optional(), branch }).strict()).query(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return buildProcessesFor(input.projectId, input.includeHidden === true, undefined, {}, input.branch)
  }),

  renameProcess: publicProcedure.input(z.object({ projectId, id: z.string().min(1).max(60), name: z.string().trim().min(1).max(80) }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return { ok: editProcess(input.projectId, input.id, { ownerName: input.name }) }
  }),

  hideProcess: publicProcedure.input(z.object({ projectId, id: z.string().min(1).max(60), hidden: z.boolean() }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return { ok: editProcess(input.projectId, input.id, { hidden: input.hidden }) }
  }),

  /** Owner only. An auto process is not stored, so it cannot be deleted: deleting it hides it instead. */
  deleteProcess: publicProcedure.input(z.object({ projectId, id: z.string().min(1).max(60) }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    if (loadProcesses(input.projectId).processes.some((p) => p.id === input.id)) return { ok: removeProcess(input.projectId, input.id, "owner", Date.now()) === "removed" }
    return { ok: editProcess(input.projectId, input.id, { hidden: true }) }
  }),

  /** Owner only: drops the agent's groups, the URL grouping shows again. */
  resetGroups: publicProcedure.input(z.object({ projectId }).strict()).mutation(({ ctx, input }) => {
    projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    return { ok: resetGroups(input.projectId) }
  }),

  requestDraft: publicProcedure.input(z.object({ projectId }).strict()).mutation(async ({ ctx, input }) => {
    const project = projectOf(ctx, input.projectId)
    requireEnabled(input.projectId)
    // the prompt depends on whether code already exists: read it first when nothing was read yet
    if (!loadSnapshot(input.projectId, "main")) await refreshStructure({ projectId: input.projectId, root: project.path, projectPath: project.path })
    const mode = draftModeOf(loadSnapshot(input.projectId, "main"))
    const { chat, subChat } = ensureProjectChat(input.projectId)
    return { chatId: chat.id, subChatId: subChat.id, mode }
  }),
})
