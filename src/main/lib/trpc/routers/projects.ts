import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { router, publicProcedure, desktopLocalProcedure, splitProcedure } from "../index"
import { getDatabase, projects } from "../../db"
import { eq, desc } from "drizzle-orm"
import { join } from "path"
import { existsSync, statSync } from "node:fs"
import { mkdir, unlink } from "node:fs/promises"
import { getGitRemoteInfo } from "../../git"
import { ASSET_ID_PATTERN, isInsideRootSync } from "../../assets/confine"
import { getAssetStore, PROJECT_ICON_KIND, type AssetRecord } from "../../assets/service"
import { trackProjectOpened } from "../../analytics"
import { getLaunchDirectory } from "../../cli"
import {
  assertOwnerCaller,
  canSeeProject,
  filterByProject,
  grantedProjectIds,
  internalServiceProjectIds,
  hasPrivateProjects,
  invalidatePrivateProjectsCache,
  isLockedOwner,
  isMemberViewer,
  isOwnerCaller,
  privateProjectIds,
  projectIdOfChat,
  PROJECT_VISIBILITIES,
  setProjectAccessGrants,
  viewerOf,
} from "../../project-visibility"
import { readSidebarOrder, SIDEBAR_SORTS, writeSidebarOrder } from "../../projects/sidebar-order"
import { listOwnerWaitingQuestions } from "../../project-orchestrator/question-store"
import { clearPin, grantUnlock, isPinConfigured, PIN_PATTERN, retryAfterSec, revokeUnlock, setPin, touchUnlock, unlockedUntil, verifyPin } from "../../projects/private-lock"
import { assertApprovedProjectPath, listApprovedDirectories, projectsRoot } from "../../project-roots"
import { getRuntime } from "../../../runtime"
import {
  getProjectCreationStatus,
  startProjectCreation,
  waitForProjectCreation,
  type CreateProjectStatus,
} from "../../projects/create"
import { ProjectCreateError } from "../../projects/errors"
import { cleanProjectName, parseGitAddress, projectFolderName } from "../../projects/naming"
import { registerProject } from "../../projects/register"
import { readPinnedProjects, setProjectPinned } from "../../projects/pins"
import { tm } from "../../i18n"
import { assertDeviceDrivePath, assertDevicePath, deviceScopeOf, isPathInScope } from "../../device-file-scope"
import { deleteProjects, planProjectDeletes, type ProjectDeleteDeps } from "../../projects/delete"
import { getPurgeJob, listPurgeJobs, planProjectPurge, startProjectPurge } from "../../projects/purge"
import { getFileManager } from "./runtime-services"
import { DEVICE_PROCEDURE_AREAS } from "../../../../shared/device-role-map"
import { decideDeviceProcedure } from "../../../../shared/device-roles"
import { deviceRoleForbidden } from "../device-access"
import type { Context } from "../index"
import { getPreviewRunner } from "../../preview-runner"

/** A deleted project's dev server goes with it (the preview runner kills only what it started). */
async function stopProjectPreviews(ids: string[]): Promise<void> {
  try {
    await getPreviewRunner().stopProjects(ids)
  } catch (error) {
    console.warn(`[projects] could not stop the preview: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Creating, cloning and importing projects is for the owner's own devices
 * (desktop window, paired desktop/phone, internal callers): agent tokens are
 * refused even if a scope ever listed these paths.
 */
const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.ownerOnly") })
  return next()
})

/** Purging projects for good: the owner only (an agent token, a member or a restricted device is refused). */
const purgeProcedure = ownerProcedure.use(({ ctx, next }) => {
  if (!isOwnerCaller(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.purgeOwnerOnly") })
  return next()
})

/**
 * Deleting project folders moves them to the Files trash, so it takes what `fileManager.trash` takes: the owner's
 * devices and window (never an agent token), a restricted device only with the right to delete files and only
 * inside its file scope. `check: false` for the side-effect-free plan.
 */
function folderDeleteDeps(ctx: Context, { check = true }: { check?: boolean } = {}): ProjectDeleteDeps {
  if (check) {
    const kind = ctx.identity.kind
    if (kind !== "device" && kind !== "local-renderer" && kind !== "internal") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.deleteFoldersOwnerOnly") })
    const role = ctx.deviceRoleValue
    if (role) {
      const decision = decideDeviceProcedure(role, DEVICE_PROCEDURE_AREAS["fileManager.trash"])
      if (!decision.allowed) throw deviceRoleForbidden(role, decision.reason, decision.area)
    }
  }
  return {
    fileManager: () => { try { return getFileManager() } catch { return null } },
    authorizeTrash: (drivePath) => assertDeviceDrivePath(ctx, drivePath, { write: true }),
  }
}

/** How long `createNew` waits before answering "running" (empty projects finish well inside it). */
export const CREATE_NEW_WAIT_MS = 8_000

function rethrow(error: unknown): never {
  if (error instanceof ProjectCreateError) throw new TRPCError({ code: error.code, message: error.message, cause: error })
  throw error
}

/** A finished-with-failure status becomes the TRPCError its caller expects. */
function settled(status: CreateProjectStatus | null): CreateProjectStatus {
  if (!status) throw new TRPCError({ code: "NOT_FOUND", message: tm("srvConnection.projects.createNotFound") })
  if (status.status === "failed") throw new TRPCError({ code: status.code, message: status.error })
  return status
}

const createSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("empty") }),
  z.object({ kind: z.literal("git"), url: z.string().trim().min(1).max(2048) }),
  z.object({ kind: z.literal("upload"), uploadId: z.string().regex(ASSET_ID_PATTERN) }),
])

export const projectsRouter = router({
  /**
   * Get launch directory from CLI args (consumed once)
   * Based on PR #16 by @caffeinum
   */
  getLaunchDirectory: desktopLocalProcedure.query(() => {
    return getLaunchDirectory()
  }),

  /**
   * List all projects
   */
  list: publicProcedure.input(z.object({ includeInternal: z.boolean().optional() }).optional()).query(({ ctx, input }) => {
    const db = getDatabase()
    const all = db.select().from(projects).orderBy(desc(projects.updatedAt)).all()
    // Private projects exist only for the owner's devices (and, for an agent token issued inside one, for it).
    // The `visibility` field itself is owner-only data.
    const viewer = viewerOf(ctx)
    const visibleToCaller = viewer.owner ? all : filterByProject(viewer, all, (project) => project.id, db)
    const rows = viewer.owner ? visibleToCaller : visibleToCaller.map(({ visibility: _visibility, ...rest }) => ({ ...rest, visibility: "normal" }))
    // Internal service projects (Home, documents) stay hidden from restricted devices.
    const restricted = ctx.identity.kind === "device" && ctx.deviceRoleValue !== undefined && ctx.deviceRoleValue.preset !== "owner"
    if (input?.includeInternal && !restricted) return rows
    const internal = internalServiceProjectIds(db, rows)
    return rows.filter(project => !internal.has(project.id))
  }),

  /**
   * Get a single project by ID
   */
  get: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) => {
      const db = getDatabase()
      const viewer = viewerOf(ctx)
      if (!viewer.owner && !canSeeProject(viewer, input.id, db)) return undefined
      return db.select().from(projects).where(eq(projects.id, input.id)).get()
    }),

  /** The pinned projects, in pin order. Kept on this runtime (hub_runtime), so every device shows the same pins. */
  pinned: publicProcedure.query(({ ctx }) => {
    const viewer = viewerOf(ctx)
    const ids = readPinnedProjects()
    if (viewer.owner) return { ids }
    const db = getDatabase()
    return { ids: ids.filter((id) => canSeeProject(viewer, id, db)) }
  }),

  /** Pin or unpin one project. */
  setPinned: publicProcedure
    .input(z.object({ id: z.string().min(1).max(200), pinned: z.boolean() }).strict())
    .mutation(({ ctx, input }) => {
      const db = getDatabase()
      const viewer = viewerOf(ctx)
      const existing = new Set(db.select({ id: projects.id }).from(projects).all().map((row) => row.id))
      if (input.pinned && (!existing.has(input.id) || (!viewer.owner && !canSeeProject(viewer, input.id, db)))) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" })
      }
      const ids = setProjectPinned(input.id, input.pinned, { existing })
      return { ids: viewer.owner ? ids : ids.filter((id) => canSeeProject(viewer, id, db)) }
    }),

  /** Owner only: make a project private or normal again (stage 1 flips the flag; the folder stays where it is). */
  setVisibility: publicProcedure
    .input(z.object({ id: z.string(), visibility: z.enum(PROJECT_VISIBILITIES) }))
    .mutation(({ ctx, input }) => {
      assertOwnerCaller(ctx)
      if (ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.ownerOnly") })
      const db = getDatabase()
      const row = db.update(projects).set({ visibility: input.visibility, updatedAt: new Date() })
        .where(eq(projects.id, input.id)).returning().get()
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" })
      invalidatePrivateProjectsCache()
      return row
    }),

  /** The order of the sidebar's projects: how they are sorted and the order the owner dragged them into. Kept on the runtime. */
  sidebarOrder: publicProcedure.query(({ ctx }) => {
    const order = readSidebarOrder()
    const viewer = viewerOf(ctx)
    return viewer.owner ? order : { ...order, ids: order.ids.filter((id) => canSeeProject(viewer, id)) }
  }),

  setSidebarOrder: publicProcedure
    .input(z.object({ sort: z.enum(SIDEBAR_SORTS).optional(), ids: z.array(z.string().min(1).max(200)).max(500).optional() }).strict())
    .mutation(({ ctx, input }) => {
      const db = getDatabase()
      const viewer = viewerOf(ctx)
      const existing = new Set(db.select({ id: projects.id }).from(projects).all().map((row) => row.id))
      // A caller never orders a project it cannot see (that would also confirm that it exists)
      const ids = input.ids?.filter((id) => existing.has(id) && (viewer.owner || canSeeProject(viewer, id, db)))
      const order = writeSidebarOrder({ ...(input.sort ? { sort: input.sort } : {}), ...(ids ? { ids } : {}) }, { existing })
      return viewer.owner ? order : { ...order, ids: order.ids.filter((id) => canSeeProject(viewer, id, db)) }
    }),

  /**
   * The code lock of the private projects. A device that has not entered the code is a locked owner: the server hides every
   * private project from it (see `viewerOf`). `configured` is false until the owner sets a code; with none, nothing is locked.
   */
  privateLockStatus: publicProcedure.query(({ ctx }) => {
    const owner = isOwnerCaller(ctx)
    const configured = isPinConfigured()
    const locked = !owner || isLockedOwner(ctx)
    return {
      owner,
      configured,
      locked,
      unlockedUntil: owner ? unlockedUntil(ctx.identity) : null,
      retryAfterSec: owner && configured ? retryAfterSec() : 0,
      // Whether the lock hides anything: the section shows for a locked device only when there is something behind it
      hasPrivate: owner && hasPrivateProjects(),
    }
  }),

  /** First time: sets the code and unlocks this device. */
  privateLockSetup: publicProcedure
    .input(z.object({ pin: z.string().regex(PIN_PATTERN) }).strict())
    .mutation(({ ctx, input }) => {
      assertOwnerCaller(ctx)
      if (ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.ownerOnly") })
      if (isPinConfigured()) return { ok: false as const, reason: "exists" as const }
      setPin(input.pin)
      return { ok: true as const, unlockedUntil: grantUnlock(ctx.identity) }
    }),

  privateLockUnlock: publicProcedure
    .input(z.object({ pin: z.string().max(32) }).strict())
    .mutation(({ ctx, input }) => {
      assertOwnerCaller(ctx)
      const check = verifyPin(input.pin)
      if (!check.ok) return check
      return { ok: true as const, unlockedUntil: grantUnlock(ctx.identity) }
    }),

  privateLockLock: publicProcedure.mutation(({ ctx }) => {
    revokeUnlock(ctx.identity)
    return { ok: true as const }
  }),

  /** The owner is at the device: the 15 idle minutes start over. */
  privateLockTouch: publicProcedure.mutation(({ ctx }) => ({ unlockedUntil: isOwnerCaller(ctx) ? touchUnlock(ctx.identity) : null })),

  /** «Сменить код»: needs the current one. */
  privateLockChange: publicProcedure
    .input(z.object({ current: z.string().max(32), next: z.string().regex(PIN_PATTERN) }).strict())
    .mutation(({ ctx, input }) => {
      assertOwnerCaller(ctx)
      if (ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.ownerOnly") })
      const check = verifyPin(input.current)
      if (!check.ok) return check
      setPin(input.next)
      return { ok: true as const, unlockedUntil: grantUnlock(ctx.identity) }
    }),

  /** Forgotten code, from the owner's device only (settings): removes the code; the private projects stay private and a new code is asked next time. */
  privateLockReset: publicProcedure
    .input(z.object({ confirm: z.literal(true) }).strict())
    .mutation(({ ctx }) => {
      assertOwnerCaller(ctx)
      // Only the owner's own desktop window: a remote device (even an owner one, locked or not) must never wipe the code and its attempt counters
      if (ctx.identity.kind !== "local-renderer") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.ownerOnly") })
      clearPin()
      return { ok: true as const }
    }),

  /** For a locked device: the private projects the owner pinned to the sidebar, as a name only (opening one asks for the code). */
  privateLockedPinned: publicProcedure.query(({ ctx }) => {
    if (!isLockedOwner(ctx)) return []
    const db = getDatabase()
    const hidden = privateProjectIds(db)
    const ids = readPinnedProjects().filter((id) => hidden.has(id))
    if (!ids.length) return []
    const names = new Map(db.select({ id: projects.id, name: projects.name }).from(projects).all().map((row) => [row.id, row.name]))
    return ids.map((id) => ({ id, name: names.get(id) ?? "" }))
  }),

  /** For a locked device: how many of the owner's questions wait in private projects (a count, nothing else). */
  privateHiddenQuestionCount: publicProcedure.query(({ ctx }) => {
    if (!isLockedOwner(ctx)) return { count: 0 }
    const db = getDatabase()
    const hidden = privateProjectIds(db)
    if (!hidden.size) return { count: 0 }
    return { count: listOwnerWaitingQuestions().filter((question) => hidden.has(projectIdOfChat(question.orchestratorChatId, db) ?? "")).length }
  }),

  /** Owner only: the projects whose files the agents of a private project may read. */
  accessGrants: publicProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) => {
      assertOwnerCaller(ctx)
      return { grantedProjectIds: grantedProjectIds(input.id) }
    }),

  setAccessGrants: publicProcedure
    .input(z.object({ id: z.string(), grantedProjectIds: z.array(z.string()).max(500) }))
    .mutation(({ ctx, input }) => {
      assertOwnerCaller(ctx)
      if (ctx.identity.kind === "agent") throw new TRPCError({ code: "FORBIDDEN", message: tm("srvConnection.projects.ownerOnly") })
      const db = getDatabase()
      const project = db.select({ id: projects.id, visibility: projects.visibility }).from(projects).where(eq(projects.id, input.id)).get()
      if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" })
      if (project.visibility !== "private") throw new TRPCError({ code: "BAD_REQUEST", message: "Access grants belong to private projects" })
      return { grantedProjectIds: setProjectAccessGrants(input.id, input.grantedProjectIds, db) }
    }),

  /**
   * Open folder picker and create project. With `path` (a folder chosen in a
   * directory browser, S16) the picker is skipped; a device caller's path is
   * confined to the approved roots.
   */
  openFolder: splitProcedure
    .input(z.object({ path: z.string().min(1) }).optional())
    .mutation(async ({ input, ctx }) => {
    // The native layer focuses the window before showing the dialog (fixes
    // first-launch timing issue on macOS).
    if (input?.path) assertDevicePath(ctx, input.path)
    const folderPath = input?.path
      ? assertApprovedProjectPath(input.path, ctx.identity)
      : await getRuntime().native.pickDirectory({
          title: "Select Project Folder",
          buttonLabel: "Open Project",
          createDirectory: true,
          windowId: ctx.getWindow?.()?.id ?? null,
        })

    if (!folderPath) {
      return null
    }
    return (await registerProject(folderPath, { refreshExisting: true })).project
  }),

  /**
   * Create a project from a known path. A device (desktop on a server
   * runtime) may only register directories under the approved roots.
   */
  create: publicProcedure
    .input(z.object({ path: z.string(), name: z.string().optional(), visibility: z.enum(PROJECT_VISIBILITIES).optional() }))
    .mutation(async ({ input, ctx }) => {
      // The role's file scope first, so a restricted device gets the role's refusal.
      assertDevicePath(ctx, input.path)
      assertApprovedProjectPath(input.path, ctx.identity)
      if (input.visibility === "private") assertOwnerCaller(ctx)
      return (await registerProject(input.path, { name: input.name, ...(input.visibility ? { visibility: input.visibility } : {}), ...(isMemberViewer(viewerOf(ctx)) ? { sharedWithMembers: true } : {}) })).project
    }),

  /**
   * «Новый проект» (desktop dialog, phone, hub assistant): a new folder in the
   * projects root (`projectsRoot()`, «Проекты») from nothing (README + git
   * init), from a git address (`git clone -- <url>`), or from an archive the
   * Mac uploaded (`{kind:"upload", uploadId}`, see `importFromMac`).
   * Validation errors are thrown at once (Russian messages). Otherwise the
   * answer is the operation's status after at most `waitMs` (default 8 s):
   * `done` with the project, or `running` — then poll `createStatus`.
   */
  createNew: ownerProcedure
    .input(z.object({
      name: z.string().max(200).optional(),
      source: createSourceSchema,
      waitMs: z.number().int().min(0).max(25_000).optional(),
      visibility: z.enum(PROJECT_VISIBILITIES).optional(),
    }))
    .mutation(async ({ input, ctx }): Promise<CreateProjectStatus> => {
      try {
        if (input.visibility === "private") assertOwnerCaller(ctx)
        const { opId } = await startProjectCreation({ name: input.name, source: input.source, ...(input.visibility === "private" ? { visibility: "private" as const } : {}), ...(isMemberViewer(viewerOf(ctx)) ? { sharedWithMembers: true } : {}) })
        return settled(await waitForProjectCreation(opId, input.waitMs ?? CREATE_NEW_WAIT_MS))
      } catch (error) {
        return rethrow(error)
      }
    }),

  /** Status of a `createNew` operation (kept for an hour): running / done / failed (as an error). */
  createStatus: ownerProcedure
    .input(z.object({ opId: z.string().uuid() }))
    .query(({ input }): CreateProjectStatus => settled(getProjectCreationStatus(input.opId))),

  /** What `createNew` would make of `name`: the folder, and whether it is already taken. */
  newProjectTarget: ownerProcedure
    .input(z.object({ name: z.string().max(200) }))
    .query(({ input }) => {
      const root = projectsRoot()
      let name: string | null = null
      try {
        name = input.name.trim() ? cleanProjectName(input.name) : null
      } catch (error) {
        return { folderName: null, path: null, rootLabel: tm("srvConnection.roots.projects"), exists: false, error: error instanceof Error ? error.message : null }
      }
      const folderName = name ? projectFolderName(name) : null
      const path = root && folderName ? join(root, folderName) : null
      return {
        folderName,
        path,
        rootLabel: tm("srvConnection.roots.projects"),
        exists: path ? existsSync(path) : false,
        error: !root ? tm("srvConnection.projects.noRoot") : name && !folderName ? tm("srvConnection.projects.nameChars") : null,
      }
    }),

  /** Projects whose folder no longer exists on this runtime (badge «Папки нет на сервере»). */
  missingPaths: ownerProcedure.query(({ ctx }) => {
    const db = getDatabase()
    const all = filterByProject(viewerOf(ctx), db.select().from(projects).all(), (row) => row.id, db)
    const internal = internalServiceProjectIds(db, all)
    const missing = all.filter((row) => !internal.has(row.id)).filter((row) => {
      try {
        return !statSync(row.path).isDirectory()
      } catch {
        return true
      }
    })
    return { ids: missing.map((row) => row.id) }
  }),

  /**
   * «С этого Mac». The desktop half (server-connection/split/projects.ts)
   * picks a Mac folder, packs and uploads it and calls `createNew` with the
   * upload, so no Mac path reaches the server. This body is the local
   * target's version: the folder is on this Mac already, register it as is.
   */
  importFromMac: splitProcedure
    .input(z.object({ key: z.string().min(1).max(200), name: z.string().max(200).optional() }))
    .mutation(async ({ input, ctx }) => {
      if (ctx.identity.kind !== "local-renderer") throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.projects.macImportOnMac") })
      const folderPath = await getRuntime().native.pickDirectory({
        title: tm("srvConnection.projectImport.pickTitle"),
        buttonLabel: tm("srvConnection.projects.pickButton"),
        windowId: ctx.getWindow?.()?.id ?? null,
      })
      if (!folderPath) return { canceled: true as const }
      const { project } = await registerProject(folderPath, { name: input.name?.trim() || undefined, refreshExisting: true })
      return { canceled: false as const, project }
    }),

  /** Progress of `importFromMac` by the renderer's key (desktop half); nothing to report locally. */
  importProgress: splitProcedure
    .input(z.object({ key: z.string().min(1).max(200) }))
    .query(() => null as null | { stage: "packing" | "uploading" | "creating" | "done" | "failed"; message: string; percent: number | null }),

  /**
   * Ensure the default Home workspace exists for the home-agent flow.
   * Creates `{userData}/home` (and a DB project named "Home") if missing.
   * No folder-picker — Gora is a personal agent, not a project IDE gate.
   */
  ensureHome: publicProcedure.mutation(async () => {
    try {
      const homePath = join(getRuntime().host.paths.userData, "home")
      console.log("[Projects] ensureHome path:", homePath)

      if (!existsSync(homePath)) {
        await mkdir(homePath, { recursive: true })
        console.log("[Projects] Created Home directory")
      }

      const db = getDatabase()
      const existing = db
        .select()
        .from(projects)
        .where(eq(projects.path, homePath))
        .get()

      if (existing) {
        console.log("[Projects] Home project already exists:", existing.id)
        return {
          ...existing,
          name: existing.name || "Home",
          updatedAt: existing.updatedAt ?? new Date(),
        }
      }

      const created = db
        .insert(projects)
        .values({
          name: "Home",
          path: homePath,
        })
        .returning()
        .get()

      if (!created) {
        throw new Error("Insert returned no row")
      }

      console.log("[Projects] Created Home project:", created.id)
      trackProjectOpened({
        id: created.id,
        hasGitRemote: false,
      })

      return created
    } catch (error) {
      console.error("[Projects] ensureHome failed:", error)
      throw error
    }
  }),

  /**
   * Rename a project
   */
  rename: publicProcedure
    .input(z.object({ id: z.string(), name: z.string().min(1) }))
    .mutation(({ input }) => {
      const db = getDatabase()
      return db
        .update(projects)
        .set({ name: input.name, updatedAt: new Date() })
        .where(eq(projects.id, input.id))
        .returning()
        .get()
    }),

  /**
   * Delete a project and all its chats. `deleteFolders` also moves its folder and its chats' worktrees to the
   * Files trash (src/main/lib/projects/delete.ts); a project with running tasks or runs is then refused.
   */
  delete: publicProcedure
    .input(z.object({ id: z.string(), deleteFolders: z.boolean().default(false) }))
    .mutation(async ({ input, ctx }) => {
      const db = getDatabase()
      await stopProjectPreviews([input.id])
      if (!input.deleteFolders) {
        return db
          .delete(projects)
          .where(eq(projects.id, input.id))
          .returning()
          .get()
      }
      const row = db.select().from(projects).where(eq(projects.id, input.id)).get()
      const [result] = await deleteProjects([input.id], { deleteFolders: true }, folderDeleteDeps(ctx))
      if (result?.status === "busy") {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.projects.deleteBusy", { name: result.name ?? input.id, items: [...result.busy!.tasks, ...result.busy!.chats].join(", ") }) })
      }
      if (result?.status === "failed") throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: result.error ?? "" })
      return row
    }),

  /** What deleting these projects with their folders would do: shown in the delete dialog before anything happens. */
  deletePlan: publicProcedure
    .input(z.object({ ids: z.array(z.string()).min(1).max(200) }))
    .query(({ input, ctx }) => planProjectDeletes(input.ids, folderDeleteDeps(ctx, { check: false }))),

  /** Bulk delete (the Projects multi-select): one result per project, in order. */
  deleteMany: publicProcedure
    .input(z.object({ ids: z.array(z.string()).min(1).max(200), deleteFolders: z.boolean().default(false) }))
    .mutation(async ({ input, ctx }) => {
      await stopProjectPreviews(input.ids)
      return {
        results: await deleteProjects(input.ids, { deleteFolders: input.deleteFolders }, input.deleteFolders ? folderDeleteDeps(ctx) : { fileManager: () => null }),
      }
    }),

  /** What «Удалить навсегда» would remove for each project, and which cannot go (busy, protected): the dialog reads it. */
  purgePlan: purgeProcedure
    .input(z.object({ ids: z.array(z.string()).min(1).max(200) }))
    .query(({ input }) => planProjectPurge(input.ids)),

  /**
   * Delete projects completely (src/main/lib/projects/purge.ts): database rows, runtime keys, assets, automations,
   * the repo folder with its history, worktrees, task-artifacts and labelled containers. Owner only. It starts a
   * background job and returns at once; a project with a running task or run is refused and named in the answer.
   * `confirm` must be the number of projects or «удалить»/«delete».
   */
  purgeMany: purgeProcedure
    .input(z.object({ ids: z.array(z.string()).min(1).max(200), confirm: z.string().max(40) }))
    .mutation(async ({ input }) => {
      const typed = input.confirm.trim().toLowerCase()
      // i18n-ignore: the typed confirmation word is matched against the owner's input, not shown
      if (typed !== String(new Set(input.ids).size) && typed !== "удалить" && typed !== "delete") {
        throw new TRPCError({ code: "BAD_REQUEST", message: tm("srvConnection.projects.purgeConfirm") })
      }
      return startProjectPurge(input.ids)
    }),

  /** Progress and log of purge jobs (one by id, or the latest). */
  purgeJobs: purgeProcedure
    .input(z.object({ id: z.string().optional() }).optional())
    .query(({ input }) => (input?.id ? [getPurgeJob(input.id)].filter((job) => job !== null) : listPurgeJobs().slice(-5))),

  /**
   * Refresh git info for a project (in case remote changed)
   */
  refreshGitInfo: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const db = getDatabase()

      // Get project
      const project = db
        .select()
        .from(projects)
        .where(eq(projects.id, input.id))
        .get()

      if (!project) {
        return null
      }

      // Get fresh git info
      const gitInfo = await getGitRemoteInfo(project.path)

      // Update project
      return db
        .update(projects)
        .set({
          updatedAt: new Date(),
          gitRemoteUrl: gitInfo.remoteUrl,
          gitProvider: gitInfo.provider,
          gitOwner: gitInfo.owner,
          gitRepo: gitInfo.repo,
        })
        .where(eq(projects.id, input.id))
        .returning()
        .get()
    }),

  /**
   * Clone a repository and add it as a project. Kept for older callers: a thin
   * wrapper over `createNew {source: git}` (any https/ssh address, GitHub's
   * `owner/repo` too) that waits for the clone. A folder of that name that is
   * already a registered project is answered as is.
   */
  cloneFromGitHub: ownerProcedure
    .input(z.object({ repoUrl: z.string().max(2048) }))
    .mutation(async ({ input }) => {
      try {
        const address = parseGitAddress(input.repoUrl)
        let opId: string
        try {
          opId = (await startProjectCreation({ source: { kind: "git", url: address.url } })).opId
        } catch (error) {
          const root = projectsRoot()
          const folder = projectFolderName(address.repoName)
          if (error instanceof ProjectCreateError && error.code === "CONFLICT" && root && folder) {
            const existing = getDatabase().select().from(projects).where(eq(projects.path, join(root, folder))).get()
            if (existing) return existing
          }
          throw error
        }
        const status = settled(await waitForProjectCreation(opId, 60 * 60 * 1000))
        if (status.status !== "done") throw new TRPCError({ code: "TIMEOUT", message: tm("srvConnection.projects.cloneRunning") })
        return status.project
      } catch (error) {
        return rethrow(error)
      }
    }),

  /**
   * Open folder picker to locate an existing clone of a specific repo
   * Validates that the selected folder matches the expected owner/repo.
   * With `path` (directory browser, S16) the picker is skipped; a device
   * caller's path is confined to the approved roots.
   */
  locateAndAddProject: splitProcedure
    .input(
      z.object({
        expectedOwner: z.string(),
        expectedRepo: z.string(),
        path: z.string().min(1).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      if (input.path) assertDevicePath(ctx, input.path)
      const folderPath = input.path
        ? assertApprovedProjectPath(input.path, ctx.identity)
        : await getRuntime().native.pickDirectory({
            title: `Locate ${input.expectedOwner}/${input.expectedRepo}`,
            buttonLabel: "Select",
            windowId: ctx.getWindow?.()?.id ?? null,
          })

      if (!folderPath) {
        return { success: false as const, reason: "canceled" as const }
      }

      const gitInfo = await getGitRemoteInfo(folderPath)

      // Validate it's the correct repo
      if (
        gitInfo.owner !== input.expectedOwner ||
        gitInfo.repo !== input.expectedRepo
      ) {
        return {
          success: false as const,
          reason: "wrong-repo" as const,
          found:
            gitInfo.owner && gitInfo.repo
              ? `${gitInfo.owner}/${gitInfo.repo}`
              : "not a git repository",
        }
      }

      const { project } = await registerProject(folderPath, { refreshExisting: true })
      return { success: true as const, project }
    }),

  /**
   * Open folder picker to choose where to clone a repository. With
   * `destination` (directory browser, S16) the picker is skipped.
   */
  pickCloneDestination: splitProcedure
    .input(z.object({ suggestedName: z.string(), destination: z.string().min(1).optional() }))
    .mutation(async ({ input, ctx }) => {
      if (input.destination) {
        assertDevicePath(ctx, input.destination, { write: true })
        const destination = assertApprovedProjectPath(input.destination, ctx.identity, { allowRoot: true })
        return { success: true as const, targetPath: join(destination, input.suggestedName) }
      }
      // Default to the projects root (else ~/.gora/repos/)
      const defaultPath = projectsRoot() ?? join(getRuntime().host.paths.home, ".gora", "repos")
      await mkdir(defaultPath, { recursive: true })

      const destination = await getRuntime().native.pickDirectory({
            title: "Choose where to clone",
            defaultPath,
            buttonLabel: "Clone Here",
            createDirectory: true,
            windowId: ctx.getWindow?.()?.id ?? null,
          })

      if (!destination) {
        return { success: false as const, reason: "canceled" as const }
      }

      const targetPath = join(destination, input.suggestedName)
      return { success: true as const, targetPath }
    }),

  /**
   * Directory browser over the runtime's approved project roots (S16): the
   * server-side replacement for the Mac folder picker. Without `path` the
   * roots are listed; a path outside them is refused (FORBIDDEN).
   */
  listServerDirectories: ownerProcedure
    .input(z.object({ path: z.string().min(1).max(4096).optional() }).optional())
    .query(({ ctx, input }) => {
      if (input?.path) assertDevicePath(ctx, input.path)
      const listing = listApprovedDirectories(input?.path)
      // A restricted device sees only the places its file scope opens.
      const scope = deviceScopeOf(ctx)
      if (!scope) return listing
      const open = (path: string) => isPathInScope(path, scope, ctx.devicePermissions)
      return {
        ...listing,
        roots: listing.roots.filter(open),
        items: listing.items.filter((item) => open(item.path)),
        parentPath: listing.parentPath && open(listing.parentPath) ? listing.parentPath : null,
      }
    }),

  /**
   * Upload a custom icon for a project (opens file picker for images)
   */
  uploadIcon: splitProcedure
    .input(z.object({
      id: z.string(),
      /** Server half of the split (S15): an icon committed through POST /uploads/:id/commit for this project. */
      uploadId: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = getDatabase()
      const project = db.select().from(projects).where(eq(projects.id, input.id)).get()
      if (!project) throw new Error("Project not found")
      const store = getAssetStore()

      let record: AssetRecord
      if (input.uploadId) {
        const uploaded = store.get(input.uploadId)
        if (!uploaded || uploaded.deletedAt !== null) throw new Error("Uploaded icon not found")
        if (uploaded.kind !== PROJECT_ICON_KIND || uploaded.ownerType !== "project" || uploaded.ownerId !== input.id) {
          throw new Error("Uploaded icon does not belong to this project")
        }
        record = uploaded
      } else {
        const picked = await getRuntime().native.pickFiles({
          title: "Select Project Icon",
          buttonLabel: "Set Icon",
          filters: [
            { name: "Images", extensions: ["png", "jpg", "jpeg", "svg", "webp", "ico"] },
          ],
          windowId: ctx.getWindow?.()?.id ?? null,
        })
        if (!picked?.[0]) return null
        record = await store.createFromFile({
          kind: PROJECT_ICON_KIND,
          ownerType: "project",
          ownerId: input.id,
          sourcePath: picked[0],
        })
      }

      // Replace the previous icon: its asset, or the pre-S15 copy under the profile.
      if (project.iconAssetId && project.iconAssetId !== record.id) {
        try { store.remove(project.iconAssetId) } catch {}
      }
      await removeLegacyIconFile(project.iconPath)

      return db
        .update(projects)
        .set({ iconAssetId: record.id, iconPath: null, updatedAt: new Date() })
        .where(eq(projects.id, input.id))
        .returning()
        .get()
    }),

  /**
   * Remove custom icon for a project
   */
  removeIcon: publicProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input }) => {
      const db = getDatabase()
      const project = db.select().from(projects).where(eq(projects.id, input.id)).get()

      if (project?.iconAssetId) {
        try { getAssetStore().remove(project.iconAssetId) } catch {}
      }
      await removeLegacyIconFile(project?.iconPath)

      return db
        .update(projects)
        .set({ iconAssetId: null, iconPath: null, updatedAt: new Date() })
        .where(eq(projects.id, input.id))
        .returning()
        .get()
    }),
})

/**
 * Delete a pre-S15 icon copy, but only when it still lives inside the profile:
 * a backfilled *external* reference points at the user's own file.
 */
async function removeLegacyIconFile(iconPath: string | null | undefined): Promise<void> {
  if (!iconPath || !existsSync(iconPath)) return
  if (!isInsideRootSync(getRuntime().host.paths.profileRoot, iconPath)) return
  try { await unlink(iconPath) } catch {}
}
