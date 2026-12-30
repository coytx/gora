import { TRPCError } from "@trpc/server"
import { z } from "zod"
import { publicProcedure, router, type Context } from "../index"
import type {
  PrivateFinderService,
  PrivateFinderStatus,
} from "../../finder/private-volume"
import type { SharedFileRecord } from "../../../../server/finder/shared-files"
import type { SharedIndex } from "../../../../server/finder/shared-files-native"
import { assertDeviceDrivePath } from "../../device-file-scope"
import type { GoraDriveService, GoraDriveStatus } from "../../../bootstrap/gora-drive"
import { tm } from "../../i18n"

const ownerProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity.kind !== "local-renderer")
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Finder controls require the owner on this Mac",
    })
  return next()
})
/** Finder controls run on this Mac only; the server never publishes them. */
const localOwnerProcedure = ownerProcedure.meta({ runsOn: "desktop-local" })
const required = <T>(service: T | null | undefined): T => {
  if (!service)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This Finder connection has not been configured",
    })
  return service
}
export interface LoginItemState { supported: boolean; enabled: boolean; active: boolean; signedIn: boolean }
/** The login item lives in Electron (desktop main registers it); the headless server has none. */
let loginItemControls: { state(): LoginItemState; set(enabled: boolean): LoginItemState } | null = null
export function setLoginItemControls(controls: typeof loginItemControls) { loginItemControls = controls }
const NO_LOGIN_ITEM: LoginItemState = { supported: false, enabled: false, active: false, signedIn: false }

/** Desktop-only factories; sessions/credentials/backend objects never cross IPC. */
export function createFinderRouter(options: {
  getPrivate?: () => PrivateFinderService | null
  getDrive?: () => GoraDriveService | null
  reveal: (path: string) => Promise<void>
}) {
  const drive = () => {
    const service = options.getDrive?.()
    if (!service) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.drive.needsServer") })
    return service
  }
  const unavailableDrive: GoraDriveStatus = { state: "unavailable", autoMount: false, mountPoint: "", serverConnected: false, uploading: 0, offline: false }
  return router({
    // «Gora» in Finder: the one disk (server files over Gora's own WebDAV).
    driveStatus: localOwnerProcedure.query(async (): Promise<GoraDriveStatus> => options.getDrive?.()?.status() ?? unavailableDrive),
    driveConnect: localOwnerProcedure.mutation(() => drive().connect()),
    driveDisconnect: localOwnerProcedure.mutation(() => drive().disconnect()),
    driveOpen: localOwnerProcedure.mutation(async () => { await drive().open(); return { opened: true as const } }),
    loginItem: localOwnerProcedure.query((): LoginItemState => loginItemControls?.state() ?? NO_LOGIN_ITEM),
    setLoginItem: localOwnerProcedure.input(z.object({ enabled: z.boolean() })).mutation(({ input }): LoginItemState => {
      if (!loginItemControls) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.finder.loginItemMacOnly") })
      return loginItemControls.set(input.enabled)
    }),
    privateStatus: localOwnerProcedure.query(
      async (): Promise<
        | PrivateFinderStatus
        | {
            state: "unconfigured"
            mountPoint: string
            safeForBroadControl: false
            pendingRequests: number
          }
      > =>
        options.getPrivate?.()?.status() ?? {
          state: "unconfigured",
          mountPoint: "",
          safeForBroadControl: false,
          pendingRequests: 0,
        },
    ),
    privateMount: localOwnerProcedure.mutation(() =>
      required(options.getPrivate?.()).mount(),
    ),
    privateUnmount: localOwnerProcedure.mutation(() =>
      required(options.getPrivate?.()).prepareForLock(),
    ),
    privateResume: localOwnerProcedure.mutation(() =>
      required(options.getPrivate?.()).resumeAfterBusy(),
    ),
    privateReveal: localOwnerProcedure.mutation(async () => {
      const service = required(options.getPrivate?.()),
        state = await service.status()
      if (state.state !== "mounted")
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "The private Finder volume is unavailable",
        })
      await options.reveal(state.mountPoint)
      return { opened: true as const }
    }),
  })
}

/** Server file APIs share the exact roots that the «Gora» Finder disk serves.
 * Root classifies these routes and persists onChange receipts in the composition layer. */
type ScopeContext = Pick<Context, "identity" | "devicePermissions" | "deviceRoleValue">

/** A device whose role is not the owner's: its file scope applies to shared records too. */
const restricted = (ctx: ScopeContext): boolean =>
  Boolean(ctx.devicePermissions && ctx.deviceRoleValue && ctx.deviceRoleValue.preset !== "owner")

/** The file-manager drive path of a shared record (`<rootId>/<relativePath>`). */
const drivePathOf = (record: Pick<SharedFileRecord, "rootId" | "relativePath">): string =>
  `${record.rootId}/${record.relativePath}`

function mayReach(ctx: ScopeContext, record: Pick<SharedFileRecord, "rootId" | "relativePath">, write = false): boolean {
  try {
    assertDeviceDrivePath(ctx, drivePathOf(record), { write })
    return true
  } catch {
    return false
  }
}

/**
 * Refuses (the role's path error) a record a restricted device may not reach;
 * an id it does not know is refused the same way, so ids reveal nothing.
 */
async function assertRecordInScope(ctx: ScopeContext, index: SharedIndex, id: string, write: boolean): Promise<void> {
  if (!restricted(ctx)) return
  const record = await index.get(id)
  assertDeviceDrivePath(ctx, record ? drivePathOf(record) : "\0", { write })
}

/** Most records one `sharedFiles.list` call returns. */
export const SHARED_FILES_LIST_MAX = 20_000

export function createSharedFilesRouter(getIndex: () => SharedIndex) {
  return router({
    // A page of the index, never all of it: a big workspace holds millions of records.
    list: publicProcedure
      .input(z.object({ limit: z.number().int().min(1).max(SHARED_FILES_LIST_MAX).optional(), offset: z.number().int().min(0).optional() }).optional())
      .query(async ({ ctx, input }) => {
        const index = getIndex()
        // The index follows the disk by itself (the watcher and the periodic pass): walking the whole tree here held every caller.
        const page = await index.page({
          limit: input?.limit ?? SHARED_FILES_LIST_MAX, offset: input?.offset,
          accept: restricted(ctx) ? (record) => mayReach(ctx, record) : undefined,
        })
        return page.records
      }),
    read: publicProcedure
      .input(z.object({ id: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        await assertRecordInScope(ctx, getIndex(), input.id, false)
        const result = await getIndex().readVersion(input.id)
        // The record may have moved between the check and the read.
        if (restricted(ctx)) assertDeviceDrivePath(ctx, drivePathOf(result.record))
        return {
          file: result.record,
          version: result.version,
          base64: result.data.toString("base64"),
        }
      }),
    write: publicProcedure
      .input(
        z.object({
          id: z.string().uuid(),
          expectedVersion: z.string().regex(/^[0-9a-f]{64}$/),
          base64: z
            .string()
            .max(28 * 1024 * 1024)
            // not a repeated group of four: V8 overflows its stack on one from a few megabytes on
            .regex(/^[A-Za-z0-9+/]*={0,2}$/)
            .refine((text) => text.length % 4 === 0),
        }),
      )
      .mutation(async ({ ctx, input }) => {
        await assertRecordInScope(ctx, getIndex(), input.id, true)
        try {
          return await getIndex().writeIfVersion(
            input.id,
            input.expectedVersion,
            Buffer.from(input.base64, "base64"),
          )
        } catch (error) {
          const code = (error as { code?: string }).code
          if (code === "FILE_CONFLICT")
            throw new TRPCError({
              code: "CONFLICT",
              message: "The Finder file changed; reload and retain both edits",
            })
          if (code === "READ_ONLY")
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Managed attachments are read-only",
            })
          throw error
        }
      }),
  })
}
