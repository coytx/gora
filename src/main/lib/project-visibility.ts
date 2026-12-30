import { and, eq, inArray, isNotNull, sql } from "drizzle-orm"
import { TRPCError } from "@trpc/server"
import { realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { getDatabase, isDatabaseOpen } from "./db"
import { chats, projectAccessGrants, projectTasks, projects, subChats } from "./db/schema"
import type { CallerIdentity } from "./trpc"
import { getRuntime } from "../runtime"
import { isIdentityLocked } from "./projects/private-lock"

type ProjectIdentity = { id: string; path: string }

/** Backing directories are app-owned, never inferred from a project's display name. */
export function internalServiceProjectIds(
  db: ReturnType<typeof getDatabase>,
  projects: readonly ProjectIdentity[],
): Set<string> {
  const { paths: runtimePaths } = getRuntime().host
  const roots = [runtimePaths.userData, ...runtimePaths.legacyProfileRoots]
  const paths = new Set(roots.flatMap(root => ["home", "documents-agent", "agents-home"].map(name => resolve(root, name))))
  const candidates = projects.filter(project => paths.has(resolve(project.path)))
  if (!candidates.length) return new Set()
  const ids = candidates.map(project => project.id)
  // Inspect only presence of recoverable content. Never load transcripts into a project list: only a project chat's are
  // looked at (the kind decides for the others), and anything longer than an empty list counts by its size alone
  // (octet_length reads no content), so this list never reads or parses a long history.
  const affiliations = db.select({
    projectId: chats.projectId,
    kind: chats.kind,
    documentSpaceId: chats.documentSpaceId,
    hasTranscript: sql<number>`CASE WHEN "chats"."kind" = 'project' THEN EXISTS (
      SELECT 1 FROM "sub_chats" AS "s" WHERE "s"."chat_id" = "chats"."id" AND
        CASE WHEN octet_length("s"."messages") > 64 THEN 1
          WHEN trim(coalesce("s"."messages", '')) = '' THEN 0
          WHEN json_valid("s"."messages") THEN
            CASE WHEN json_type("s"."messages") = 'array' AND json_array_length("s"."messages") = 0 THEN 0 ELSE 1 END
          ELSE 1 END
    ) ELSE 0 END`,
  }).from(chats).where(inArray(chats.projectId, ids)).all()
  const protectedIds = new Set(db.select({ projectId: projectTasks.projectId }).from(projectTasks)
    .where(inArray(projectTasks.projectId, ids)).groupBy(projectTasks.projectId).all().map(row => row.projectId))
  for (const chat of affiliations) {
    // Explicit Hub/document chats belong to their own UI. Empty project chats
    // were automatically generated in older builds and do not prove real work.
    if (chat.kind === "hub" || chat.kind === "agent" || (chat.kind === "document" && chat.documentSpaceId)) continue
    if (chat.kind === "project" && !chat.hasTranscript) continue
    protectedIds.add(chat.projectId)
  }
  return new Set(ids.filter(id => !protectedIds.has(id)))
}

// ---------------------------------------------------------------------------------------------
// Private projects (stage 1: soft isolation). A private project is hidden from the Hub, from the agents of
// every other project, from lists and searches, and from every device that is not an owner device. Its
// agents see only the projects the owner granted to it. See docs/private-projects.md.
// ---------------------------------------------------------------------------------------------

export const PROJECT_VISIBILITIES = ["normal", "private"] as const
export type ProjectVisibility = (typeof PROJECT_VISIBILITIES)[number]

type Db = ReturnType<typeof getDatabase>

/** The part of a tRPC context the visibility rules read. */
export interface VisibilityCaller {
  identity: CallerIdentity
  deviceRoleValue?: { preset?: string } | undefined
  /** The member behind a device call (`Context.memberValue`, or what `requireIdentity` resolved). */
  member?: { id: string; role: string } | null | undefined
  memberValue?: { id: string; role: string } | null | undefined
}

/** Internal sources that act for an agent, not for the owner: they never see private projects. */
const AGENT_LIKE_INTERNAL_SOURCE = /^(?:hub|locked|reminder-agent|subagent-catalog)/

/**
 * Who is looking. `owner` sees everything. A non-owner sees no private project, except an agent token issued
 * inside a private project (`scopeProjectId`): that one sees only its own project and the granted ones.
 * A team member (`memberId`, a person below owner on a device) sees only the projects shared with all members
 * (`projects.access = 'all'`) that are not private: every other project, chat, task and path is hidden.
 */
export type Viewer = { owner: true } | { owner: false; scopeProjectId?: string; memberId?: string }

export const OWNER_VIEWER: Viewer = { owner: true }
/** The Hub, background jobs and any other agent-like caller without a project. */
export const AGENT_VIEWER: Viewer = { owner: false }

/**
 * An owner device that has not entered the private-projects code: it sees what an agent sees (no private project).
 * Owner-only operations still ask `ownerViewerOf`, which ignores the lock.
 */
export function viewerOf(ctx: VisibilityCaller): Viewer {
  const viewer = ownerViewerOf(ctx)
  return viewer.owner && isIdentityLocked(ctx.identity) ? AGENT_VIEWER : viewer
}

/** Who is looking, the code lock not applied: `owner` means an owner device or the local window. */
export function ownerViewerOf(ctx: VisibilityCaller): Viewer {
  const identity = ctx.identity
  switch (identity.kind) {
    case "local-renderer":
      return OWNER_VIEWER
    case "internal":
      return AGENT_LIKE_INTERNAL_SOURCE.test(identity.source) ? AGENT_VIEWER : OWNER_VIEWER
    case "device": {
      const member = ctx.member ?? ctx.memberValue
      // A member below owner: their project list, whatever the device's own restriction says.
      if (member && member.role !== "owner") return { owner: false, memberId: member.id }
      // Direct callers (tests) have no role: owner rights, as everywhere else.
      return ctx.deviceRoleValue && ctx.deviceRoleValue.preset !== "owner" ? AGENT_VIEWER : OWNER_VIEWER
    }
    case "agent":
      return { owner: false, ...(identity.projectId ? { scopeProjectId: identity.projectId } : {}) }
    default:
      return AGENT_VIEWER
  }
}

/**
 * The viewer for tools running inside a chat: the agent of a private project sees that project and its
 * grants; every other chat (the Hub included) sees no private project. Fails closed on errors.
 */
/** True for a team member's viewer: the project list, not the private flag, decides what they see. */
export const isMemberViewer = (viewer: Viewer): boolean => !viewer.owner && viewer.memberId !== undefined

/** Projects shared with every member and not private: all a member below owner reaches. */
export function sharedProjectIds(db: Db = getDatabase()): Set<string> {
  return new Set(db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.access, "all"), eq(projects.visibility, "normal"))).all().map(row => row.id))
}

/** Projects the viewer must not reach. Empty for the owner; every project outside the shared set for a member. */
export function hiddenProjectIds(viewer: Viewer, db: Db = getDatabase()): Set<string> {
  if (viewer.owner) return new Set()
  const visible = projectVisibilityFor(viewer, db)
  const ids = viewer.memberId !== undefined
    ? db.select({ id: projects.id }).from(projects).all().map(row => row.id)
    : [...privateProjectIds(db)]
  return new Set(ids.filter(id => !visible(id)))
}

export function viewerForChat(chatId: string | null | undefined, db: Db = getDatabase()): Viewer {
  try {
    const own = projectIdOfChat(chatId, db)
    if (own && isPrivateProject(own, db)) return { owner: false, scopeProjectId: own }
  } catch { /* the plain agent viewer hides every private project */ }
  return AGENT_VIEWER
}

export function isOwnerCaller(ctx: VisibilityCaller): boolean {
  return ownerViewerOf(ctx).owner
}

/** True for an owner device that must enter the private-projects code before private projects show. */
export function isLockedOwner(ctx: VisibilityCaller): boolean {
  return ownerViewerOf(ctx).owner && isIdentityLocked(ctx.identity)
}

/** Throws FORBIDDEN unless the caller is an owner device or the local window. */
export function assertOwnerCaller(ctx: VisibilityCaller): void {
  if (!isOwnerCaller(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "Only the owner may do this" })
}

// Whether any private project exists. Production has none until the owner makes one, and every guard below
// starts from this answer, so the normal case pays one cached boolean instead of queries and path resolution.
// Writers (setVisibility, registerProject) invalidate it; the short expiry covers any other writer.
const PRIVATE_CACHE_MS = 2_000
let privateCache: { db: Db; at: number; value: boolean } | null = null

export function invalidatePrivateProjectsCache(): void {
  privateCache = null
}

export function hasPrivateProjects(db: Db = getDatabase()): boolean {
  const now = Date.now()
  if (privateCache && privateCache.db === db && now - privateCache.at < PRIVATE_CACHE_MS) return privateCache.value
  const value = db.select({ id: projects.id }).from(projects).where(eq(projects.visibility, "private")).limit(1).get() !== undefined
  privateCache = { db, at: now, value }
  return value
}

export function privateProjectIds(db: Db = getDatabase()): Set<string> {
  if (!hasPrivateProjects(db)) return new Set()
  return new Set(db.select({ id: projects.id }).from(projects).where(eq(projects.visibility, "private")).all().map(row => row.id))
}

export function isPrivateProject(projectId: string | null | undefined, db: Db = getDatabase()): boolean {
  if (!projectId || !hasPrivateProjects(db)) return false
  return db.select({ id: projects.id }).from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.visibility, "private"))).get() !== undefined
}

export function grantedProjectIds(privateProjectId: string, db: Db = getDatabase()): string[] {
  return db.select({ id: projectAccessGrants.grantedProjectId }).from(projectAccessGrants)
    .where(eq(projectAccessGrants.privateProjectId, privateProjectId)).all().map(row => row.id)
}

/** Replaces the grants of a private project. Unknown ids, the project itself and duplicates are dropped. */
export function setProjectAccessGrants(projectId: string, grantedIds: readonly string[], db: Db = getDatabase()): string[] {
  const known = new Set(db.select({ id: projects.id }).from(projects).all().map(row => row.id))
  const next = [...new Set(grantedIds)].filter(id => id !== projectId && known.has(id))
  db.delete(projectAccessGrants).where(eq(projectAccessGrants.privateProjectId, projectId)).run()
  if (next.length) db.insert(projectAccessGrants).values(next.map(grantedProjectId => ({ privateProjectId: projectId, grantedProjectId }))).run()
  return next
}

/** A predicate: may this viewer see the project? Computes the private set once. */
export function projectVisibilityFor(viewer: Viewer, db: Db = getDatabase()): (projectId: string) => boolean {
  if (viewer.owner) return () => true
  if (viewer.memberId !== undefined) {
    const shared = sharedProjectIds(db)
    return projectId => shared.has(projectId)
  }
  if (!hasPrivateProjects(db)) return () => true
  const hidden = privateProjectIds(db)
  if (viewer.scopeProjectId && hidden.has(viewer.scopeProjectId)) {
    const allowed = new Set([viewer.scopeProjectId, ...grantedProjectIds(viewer.scopeProjectId, db)])
    return projectId => allowed.has(projectId)
  }
  return projectId => !hidden.has(projectId)
}

/** Keeps the rows whose project the viewer may see (`getId` picks the project id of a row). */
export function filterByProject<T>(viewer: Viewer, rows: readonly T[], getId: (row: T) => string | null | undefined, db: Db = getDatabase()): T[] {
  if (viewer.owner || (viewer.memberId === undefined && !hasPrivateProjects(db))) return [...rows]
  const visible = projectVisibilityFor(viewer, db)
  return rows.filter(row => { const id = getId(row); return id ? visible(id) : true })
}

export function canSeeProject(viewer: Viewer, projectId: string | null | undefined, db: Db = getDatabase()): boolean {
  if (viewer.owner || !projectId) return true
  if (viewer.memberId === undefined && !hasPrivateProjects(db)) return true
  return projectVisibilityFor(viewer, db)(projectId)
}

/** NOT_FOUND (not FORBIDDEN: the answer must not confirm that the project exists) unless the viewer may see it. */
export function assertProjectVisible(viewer: Viewer, projectId: string | null | undefined, db: Db = getDatabase()): void {
  if (!canSeeProject(viewer, projectId, db)) throw new TRPCError({ code: "NOT_FOUND", message: "Project not found" })
}

export function projectIdOfChat(chatId: string | null | undefined, db: Db = getDatabase()): string | null {
  if (!chatId) return null
  return db.select({ projectId: chats.projectId }).from(chats).where(eq(chats.id, chatId)).get()?.projectId ?? null
}

export function projectIdOfSubChat(subChatId: string | null | undefined, db: Db = getDatabase()): string | null {
  if (!subChatId) return null
  const chatId = db.select({ chatId: subChats.chatId }).from(subChats).where(eq(subChats.id, subChatId)).get()?.chatId
  return projectIdOfChat(chatId, db)
}

export function projectIdOfTask(taskId: string | null | undefined, db: Db = getDatabase()): string | null {
  if (!taskId) return null
  return db.select({ projectId: projectTasks.projectId }).from(projectTasks).where(eq(projectTasks.id, taskId)).get()?.projectId ?? null
}

export function isPrivateChat(chatId: string | null | undefined, db: Db = getDatabase()): boolean {
  return isPrivateProject(projectIdOfChat(chatId, db), db)
}

export function canSeeChat(viewer: Viewer, chatId: string | null | undefined, db: Db = getDatabase()): boolean {
  if (viewer.owner || !chatId) return true
  if (viewer.memberId === undefined && !hasPrivateProjects(db)) return true
  return canSeeProject(viewer, projectIdOfChat(chatId, db), db)
}

export function assertChatVisible(viewer: Viewer, chatId: string | null | undefined, db: Db = getDatabase()): void {
  if (!canSeeChat(viewer, chatId, db)) throw new TRPCError({ code: "NOT_FOUND", message: "Chat not found" })
}

function realOrSelf(path: string): string {
  const abs = resolve(path)
  try { return realpathSync(abs) } catch {
    try { return join(realpathSync(dirname(abs)), basename(abs)) } catch { return abs }
  }
}

/** The folders of a project: its own and the worktrees of its chats (real paths, no duplicates). */
// Resolving every project and chat worktree costs a filesystem walk per path (hundreds of realpath calls), and
// callers ask once per listed file: a file list of a big folder froze the event loop for 25-35 s and dropped every
// client. The roots are reused for a short while; a project created meanwhile is picked up within ROOTS_TTL_MS.
const ROOTS_TTL_MS = 3_000
let rootsCache: { db: Db; at: number; value: Map<string, string[]> } | null = null

export function projectRootsById(db: Db = getDatabase()): Map<string, string[]> {
  const now = Date.now()
  if (rootsCache && rootsCache.db === db && now - rootsCache.at < ROOTS_TTL_MS) return rootsCache.value
  const value = computeProjectRootsById(db)
  rootsCache = { db, at: Date.now(), value }
  return value
}

/** Drops the cached roots (tests, and writers that need the next check to see a new project at once). */
export function forgetProjectRoots(): void { rootsCache = null }

function computeProjectRootsById(db: Db): Map<string, string[]> {
  const out = new Map<string, Set<string>>()
  const add = (id: string, path: string | null | undefined) => {
    if (!path) return
    const set = out.get(id) ?? new Set<string>()
    set.add(realOrSelf(path))
    set.add(resolve(path))
    out.set(id, set)
  }
  for (const row of db.select({ id: projects.id, path: projects.path }).from(projects).all()) add(row.id, row.path)
  for (const row of db.select({ projectId: chats.projectId, worktreePath: chats.worktreePath }).from(chats)
    .where(isNotNull(chats.worktreePath)).all()) add(row.projectId, row.worktreePath)
  return new Map([...out].map(([id, set]) => [id, [...set]]))
}

function withinRoot(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** Folders of every private project (project folder + worktrees of its chats). */
export function privateRoots(db: Db = getDatabase()): string[] {
  const ids = privateProjectIds(db)
  if (!ids.size) return []
  const roots = projectRootsById(db)
  return [...ids].flatMap(id => roots.get(id) ?? [])
}

/** True when `path` lies inside a private project's folder or one of its worktrees. */
export function isPrivatePath(path: string, db: Db = getDatabase()): boolean {
  if (!path || !hasPrivateProjects(db)) return false
  const target = realOrSelf(path)
  return privateRoots(db).some(root => withinRoot(root, target) || withinRoot(root, resolve(path)))
}

/** True when the viewer may not touch `path` because it is inside a private project they cannot see. */
export function isPathHiddenFrom(viewer: Viewer, path: string, db: Db = getDatabase()): boolean {
  if (viewer.owner || !path) return false
  if (viewer.memberId === undefined && !hasPrivateProjects(db)) return false
  const target = realOrSelf(path)
  const abs = resolve(path)
  const roots = projectRootsById(db)
  for (const id of hiddenProjectIds(viewer, db)) {
    if ((roots.get(id) ?? []).some(root => withinRoot(root, target) || withinRoot(root, abs))) return true
  }
  return false
}

const EVENT_ID_KEYS = ["projectId", "chatId", "subChatId", "taskId", "orchestratorChatId", "parentChatId", "sourceChatId"] as const
const EVENT_PATH_KEYS = ["filePath", "worktreePath", "projectPath", "cwd", "path"] as const

/**
 * True when a runtime event (`runs:changed`, `workspace:changed`, `file-changed` ...) names a project, chat,
 * sub-chat, task or folder the viewer may not see. The event bus carries every project's events; a non-owner
 * stream must drop these. Looks at the payload's own fields and one level of nesting; fails closed.
 */
export function eventHiddenFrom(viewer: Viewer, payload: unknown, database?: Db): boolean {
  if (viewer.owner || !payload || typeof payload !== "object") return false
  try {
    // No profile database open (a bare transport): no private project can exist.
    if (!database && !isDatabaseOpen()) return false
    const db = database ?? getDatabase()
    if (viewer.memberId === undefined && !hasPrivateProjects(db)) return false
    const visit = (record: Record<string, unknown>, depth: number): boolean => {
      for (const key of EVENT_ID_KEYS) {
        const value = record[key]
        if (typeof value !== "string" || !value) continue
        const projectId = key === "projectId" ? value : key === "subChatId" ? projectIdOfSubChat(value, db) : key === "taskId" ? projectIdOfTask(value, db) : projectIdOfChat(value, db)
        if (!canSeeProject(viewer, projectId, db)) return true
      }
      for (const key of EVENT_PATH_KEYS) {
        const value = record[key]
        if (typeof value === "string" && value.startsWith("/") && isPathHiddenFrom(viewer, value, db)) return true
      }
      if (depth < 2) {
        for (const value of Object.values(record)) {
          if (value && typeof value === "object" && !Array.isArray(value) && visit(value as Record<string, unknown>, depth + 1)) return true
          if (Array.isArray(value) && value.length <= 200) for (const item of value) if (item && typeof item === "object" && visit(item as Record<string, unknown>, depth + 1)) return true
        }
      }
      return false
    }
    return visit(payload as Record<string, unknown>, 0)
  } catch {
    return true
  }
}

/**
 * Scope the command guard enforces for a chat's agent. A normal project's agent (and the Hub) may not touch
 * any private root. A private project's agent may touch its own roots and the granted projects' roots, and
 * no other project's root (soft: scratch, temp and system paths stay open). `null` = nothing to enforce.
 */
export interface GuardScope {
  /** Real paths the agent must not touch. */
  forbiddenRoots: string[]
  /** Real paths that stay allowed when they lie inside a forbidden root (own project, grants). */
  allowedRoots: string[]
  /** Own project is private. */
  private: boolean
}

export function guardScopeForChat(chatId: string, db: Db = getDatabase()): GuardScope | null {
  const own = projectIdOfChat(chatId, db)
  const privateIds = privateProjectIds(db)
  if (!own || !privateIds.has(own)) {
    if (!privateIds.size) return null
    const roots = projectRootsById(db)
    return { forbiddenRoots: [...privateIds].flatMap(id => roots.get(id) ?? []), allowedRoots: [], private: false }
  }
  const roots = projectRootsById(db)
  const allowedIds = new Set([own, ...grantedProjectIds(own, db)])
  const allowedRoots = [...allowedIds].flatMap(id => roots.get(id) ?? [])
  const forbiddenRoots = [...roots].filter(([id]) => !allowedIds.has(id)).flatMap(([, list]) => list)
    // A folder that is a filesystem root or sits directly under it would shadow everything.
    .filter(root => root.split("/").filter(Boolean).length >= 2)
  return { forbiddenRoots, allowedRoots, private: true }
}
