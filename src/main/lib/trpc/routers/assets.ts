/**
 * Asset metadata (server-runtime slice S15). Bytes never travel over tRPC:
 * the renderer loads `gora-asset://<id>` and the server serves
 * `GET /assets/:id`; uploads use `POST /uploads` (src/server/uploads.ts).
 */
import { z } from "zod"
import type { DeviceArea } from "../../../../shared/device-roles"
import { router, publicProcedure, type Context } from "../index"
import { hasPrivateProjects, projectIdOfChat, projectIdOfSubChat, projectVisibilityFor, viewerOf, type Viewer, type VisibilityCaller } from "../../project-visibility"
import { ASSET_ID_PATTERN, ASSET_KIND_PATTERN } from "../../assets/confine"
import { DIARY_ATTACHMENT_OWNER, DIARY_IMPORT_OWNER, FILE_UPLOAD_OWNER, PERSON_PHOTO_OWNER, PROJECT_ICON_OWNER, SPACE_SOURCE_OWNER } from "../../assets/ids"
import { getAssetStore, toPublicAsset } from "../../assets/service"
import { PROJECT_IMPORT_OWNER } from "../../projects/ids"

const assetId = z.string().regex(ASSET_ID_PATTERN)

/**
 * The area whose data an asset belongs to, by its `owner_type`. A restricted
 * device sees an asset only when its role reads that area; an owner type
 * missing here (or none) is the owner's only.
 */
const ASSET_OWNER_AREAS: Readonly<Record<string, DeviceArea>> = {
  [DIARY_ATTACHMENT_OWNER]: "hub",
  [DIARY_IMPORT_OWNER]: "hub",
  [SPACE_SOURCE_OWNER]: "hub",
  [PERSON_PHOTO_OWNER]: "hub",
  // Pictures an agent attached to a chat (project-orchestrator tools).
  chat: "chats",
  "sub-chat": "chats",
  // Documents the owner attached in the composer, before they belong to a message.
  "chat-upload": "chats",
  [PROJECT_ICON_OWNER]: "projects",
  [PROJECT_IMPORT_OWNER]: "projects",
  [FILE_UPLOAD_OWNER]: "files",
}

export function assetOwnerArea(ownerType: string | null | undefined): DeviceArea | null {
  return typeof ownerType === "string" && Object.hasOwn(ASSET_OWNER_AREAS, ownerType) ? ASSET_OWNER_AREAS[ownerType]! : null
}

/** Whether the caller may see an asset owned by `ownerType` (everyone but a restricted device may). */
function mayReadAsset(ctx: Pick<Context, "devicePermissions" | "deviceRoleValue">, ownerType: string | null | undefined): boolean {
  const role = ctx.deviceRoleValue
  if (!role || role.preset === "owner" || !ctx.devicePermissions) return true
  const area = assetOwnerArea(ownerType)
  return area !== null && ctx.devicePermissions.areas[area] !== "none"
}

/** Owner types whose asset belongs to a project; the others are judged by their area alone. */
const PROJECT_OWNER_TYPES: ReadonlySet<string> = new Set(["chat", "sub-chat", "chat-upload", PROJECT_ICON_OWNER, PROJECT_IMPORT_OWNER])

/** null when the project cannot be told: the composer's one pool, an import archive, a chat or sub-chat that is gone. */
function assetProjectId(ownerType: string, ownerId: string | null): string | null {
  if (ownerType === "chat") return projectIdOfChat(ownerId)
  if (ownerType === "sub-chat") return projectIdOfSubChat(ownerId)
  return ownerType === PROJECT_ICON_OWNER ? ownerId : null
}

/**
 * The other routers' project visibility, applied to assets. `byId` answers for an asset whose project cannot be told:
 * true when the caller names its id (only a transcript it may read gives one, so pictures in visible chats keep
 * working), false for lists and removal.
 */
export function assetProjectFilter(caller: VisibilityCaller): (record: { ownerType: string | null; ownerId: string | null }, byId: boolean) => boolean {
  let viewer: Viewer | undefined
  let visible: ((projectId: string) => boolean) | undefined
  return ({ ownerType, ownerId }, byId) => {
    if (!ownerType || !PROJECT_OWNER_TYPES.has(ownerType)) return true
    viewer ??= viewerOf(caller)
    if (viewer.owner || (viewer.memberId === undefined && !hasPrivateProjects())) return true
    const projectId = assetProjectId(ownerType, ownerId)
    if (!projectId) return byId
    visible ??= projectVisibilityFor(viewer)
    return visible(projectId)
  }
}

export const assetsRouter = router({
  get: publicProcedure.input(z.object({ id: assetId })).query(({ ctx, input }) => {
    const record = getAssetStore().get(input.id)
    return record && mayReadAsset(ctx, record.ownerType) && assetProjectFilter(ctx)(record, true) ? toPublicAsset(record) : null
  }),

  list: publicProcedure
    .input(
      z
        .object({
          kind: z.string().regex(ASSET_KIND_PATTERN).optional(),
          ownerType: z.string().min(1).max(64).optional(),
          ownerId: z.string().min(1).max(200).optional(),
          includeDeleted: z.boolean().optional(),
        })
        .optional(),
    )
    .query(({ ctx, input }) => {
      const inProject = assetProjectFilter(ctx)
      return getAssetStore()
        .list(input ?? {})
        .filter((record) => mayReadAsset(ctx, record.ownerType) && inProject(record, false))
        .map(toPublicAsset)
    }),

  /** Delete the bytes and tombstone the row (owners keep their own references). */
  remove: publicProcedure.input(z.object({ id: assetId })).mutation(({ ctx, input }) => {
    const role = ctx.deviceRoleValue
    if (role && role.preset !== "owner" && ctx.devicePermissions) {
      // A restricted device removes only assets of an area its role grants in full.
      const area = assetOwnerArea(getAssetStore().get(input.id)?.ownerType)
      if (!area || ctx.devicePermissions.areas[area] !== "full") return { removed: false }
    }
    const record = getAssetStore().get(input.id)
    if (record && !assetProjectFilter(ctx)(record, false)) return { removed: false }
    return { removed: getAssetStore().remove(input.id) }
  }),
})
