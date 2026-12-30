/**
 * `runtimeTarget.*` — the desktop-local procedures that manage the runtime
 * target (server-runtime slice S9, plan §6.2 "runtime router").
 *
 * Mounted next to the app router by `createDesktopRouter()` (./index.ts);
 * every procedure is a `desktopLocalProcedure`, so it runs on the Mac
 * whatever the target. Named `runtimeTarget` because the server already owns
 * `runtime.*` (whoami/listDevices/revokeDevice/events); those are reachable
 * here as explicit forwarders. No procedure returns or accepts the device
 * token; `connect` takes the one-time bootstrap code only.
 */
import { TRPCError } from "@trpc/server"
import { observable } from "@trpc/server/observable"
import { z } from "zod"
import { ProcedureErrorData, desktopLocalProcedure, router } from "../lib/trpc"
import { getAppRouteManifest } from "../lib/trpc/route-manifest"
import { getRuntime } from "../runtime"
import type { CapabilityCode } from "../runtime/native"
import { ServerConnection, ServerConnectionError } from "./connection"
import { assertServerReachable, toForwardedError } from "./facade-router"
import { pendingSplitProcedures } from "./split"
import { AREA_ACCESS_LEVELS, DEVICE_FILE_SCOPES, DEVICE_ROLE_PRESETS } from "../../shared/device-roles"
import { PreviewProxyManager } from "./preview-proxy"
import { tm } from "../lib/i18n"

/** Native operations the desktop shell always performs itself. */
const DESKTOP_NATIVE_CAPABILITIES: CapabilityCode[] = [
  "native.pickFiles",
  "native.pickDirectory",
  "native.saveFile",
  "native.openExternal",
  "native.openPath",
  "native.showItemInFolder",
  "native.trash",
  "native.clipboard",
  "native.notify",
  "lifecycle.relaunch",
]

function toTRPCError(error: unknown): TRPCError {
  if (error instanceof TRPCError) return error
  if (error instanceof ServerConnectionError) {
    return new TRPCError({
      code: "PRECONDITION_FAILED",
      message: error.message,
      cause: new ProcedureErrorData({ cause: error.code }, error.message),
    })
  }
  return new TRPCError({
    code: "INTERNAL_SERVER_ERROR",
    message: error instanceof Error ? error.message : String(error),
  })
}

function requireServerClient(connection: ServerConnection) {
  const client = connection.getClient()
  if (connection.getActiveTarget().kind !== "server" || !client) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This Gora runs on the local runtime; there is no server to ask",
      cause: new ProcedureErrorData({ cause: "LOCAL_RUNTIME" }),
    })
  }
  assertServerReachable(client)
  return client
}

/** Call the server's `path` with the device identity; server errors keep their code, message and allow-listed data. */
async function forwardToServer(connection: ServerConnection, type: "query" | "mutation", path: string, input?: unknown) {
  const client = requireServerClient(connection)
  try {
    return type === "query" ? await client.query(path, input) : await client.mutation(path, input)
  } catch (error) {
    throw toForwardedError(error)
  }
}

const deviceIdInput = z.object({ deviceId: z.string().min(1).max(200) }).strict()
const areaLevel = z.enum(AREA_ACCESS_LEVELS)
/** Same shape as the server's `runtime.access.setRole` role input (src/server/runtime-router.ts). */
const roleInput = z
  .object({
    preset: z.enum(DEVICE_ROLE_PRESETS),
    permissions: z
      .object({
        areas: z
          .object({
            chats: areaLevel,
            projects: areaLevel,
            terminal: areaLevel,
            files: areaLevel,
            hub: areaLevel,
            settings: areaLevel,
            devices: areaLevel,
            mac: areaLevel,
            vault: areaLevel,
          })
          .strict(),
        fileScope: z.enum(DEVICE_FILE_SCOPES),
      })
      .strict()
      .optional(),
  })
  .strict()

const previewLease = z
  .object({ port: z.number().int().min(1).max(65535), leaseId: z.string().trim().min(8).max(64) })
  .strict()

/** One local preview proxy per connection (./preview-proxy.ts), created on the first preview. */
const previewProxies = new WeakMap<ServerConnection, PreviewProxyManager>()
function previewProxyOf(connection: ServerConnection): PreviewProxyManager {
  let manager = previewProxies.get(connection)
  if (!manager) {
    const created = new PreviewProxyManager({ upstream: () => connection.getResourceTransport() })
    manager = created
    previewProxies.set(connection, created)
    try {
      getRuntime().lifecycle.onShutdown({ name: "preview-proxy", run: () => created.closeAll() })
    } catch {
      /* no runtime installed (tests) */
    }
  }
  return manager
}

export function createRuntimeTargetRouter(connection: ServerConnection) {
  return router({
    /**
     * The dock preview of a dev server that runs on the server: start (or
     * reuse) this Mac's local proxy for that server port and hold `leaseId` on
     * it; call again to renew the lease. Answers the local URL the webview
     * loads; the token stays in the main process.
     */
    previewOpen: desktopLocalProcedure.input(previewLease).mutation(async ({ input }) => {
      if (connection.getActiveTarget().kind !== "server" || !connection.getResourceTransport()) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: tm("srvMisc.preview.noServer"),
          cause: new ProcedureErrorData({ cause: "LOCAL_RUNTIME" }),
        })
      }
      const handle = await previewProxyOf(connection).open(input.port, input.leaseId)
      return { port: handle.port, url: handle.url }
    }),

    /** The preview holding `leaseId` closed: its proxy stops once nothing else uses it. */
    previewRelease: desktopLocalProcedure.input(previewLease).mutation(({ input }) => {
      previewProxies.get(connection)?.release(input.port, input.leaseId)
      return { ok: true }
    }),

    /** Active target, connection status and whether a restart would switch. */
    getTarget: desktopLocalProcedure.query(() => connection.getStatus()),

    /** Current status first, then every change (connection state, tunnel, target). */
    onTargetChanged: desktopLocalProcedure.subscription(() =>
      observable<ReturnType<ServerConnection["getStatus"]>>((emit) => {
        emit.next(connection.getStatus())
        return connection.onChange((status) => emit.next(status))
      }),
    ),

    /**
     * Register this Mac with a server: start the tunnel (or use a loopback
     * URL), redeem the one-time bootstrap code, verify the token, persist the
     * target. The switch applies on the next launch (`restart`).
     */
    connect: desktopLocalProcedure
      .input(
        z
          .object({
            sshHost: z.string().trim().min(1).max(253).optional(),
            sshUser: z.string().trim().min(1).max(64).optional(),
            identityFile: z.string().trim().min(1).max(1024).optional(),
            sshPort: z.number().int().min(1).max(65535).optional(),
            knownHostsFile: z.string().trim().min(1).max(1024).optional(),
            baseUrl: z.string().trim().min(1).max(2048).optional(),
            remotePort: z.number().int().min(1).max(65535).optional(),
            bootstrapCode: z.string().trim().min(1).max(256),
            deviceLabel: z.string().trim().min(1).max(120).optional(),
          })
          .strict(),
      )
      .mutation(async ({ input }) => {
        try {
          return await connection.connect(input)
        } catch (error) {
          throw toTRPCError(error)
        }
      }),

    /** Back to the local runtime (token removed). Applies on the next launch. */
    disconnect: desktopLocalProcedure.mutation(async () => {
      try {
        return await connection.disconnect()
      } catch (error) {
        throw toTRPCError(error)
      }
    }),

    /** Re-probe the server (and restart a failed tunnel). */
    reconnect: desktopLocalProcedure.mutation(async () => {
      try {
        return await connection.reconnect()
      } catch (error) {
        throw toTRPCError(error)
      }
    }),

    /** Relaunch so the configured target becomes the active one. */
    restart: desktopLocalProcedure.mutation(() => {
      // Let the response reach the renderer before the app quits.
      setTimeout(() => {
        try {
          getRuntime().lifecycle.relaunch()
        } catch (error) {
          console.error("[server-connection] relaunch failed:", error)
        }
      }, 200)
      return { ok: true }
    }),

    /** What the current target can do, and which procedures are not available on it. */
    getCapabilities: desktopLocalProcedure.query(() => {
      const status = connection.getStatus()
      return {
        kind: status.kind,
        status: status.status,
        /** Native operations run on this Mac for every target. */
        nativeOps: DESKTOP_NATIVE_CAPABILITIES,
        /** Split procedures without a desktop half yet (S16 implemented them all; kept for forward compatibility). */
        unavailableProcedures: status.kind === "server" ? pendingSplitProcedures(getAppRouteManifest()) : [],
        /** Server mode: project import browses server directories; a Mac folder cannot be uploaded. */
        serverDirectoryBrowser: status.kind === "server",
        folderUpload: false,
        localDatabase: status.kind === "local",
      }
    }),

    // ── Explicit forwarders to the server's `runtime.*` ──────────────────────

    whoami: desktopLocalProcedure.query(async () => {
      const client = requireServerClient(connection)
      try {
        return await client.query("runtime.whoami")
      } catch (error) {
        throw toForwardedError(error)
      }
    }),

    listDevices: desktopLocalProcedure.query(async () => {
      const client = requireServerClient(connection)
      try {
        return await client.query("runtime.listDevices")
      } catch (error) {
        throw toForwardedError(error)
      }
    }),

    revokeDevice: desktopLocalProcedure
      .input(z.object({ deviceId: z.string().min(1) }))
      .mutation(async ({ input }) => {
        const client = requireServerClient(connection)
        try {
          return await client.mutation("runtime.revokeDevice", input)
        } catch (error) {
          throw toForwardedError(error)
        }
      }),

    /**
     * The server's `runtime.access.*` (settings «Devices & access»): this
     * device's role, the overview (devices with roles and live sessions,
     * tokens, audit) and the owner-only changes. Refusals keep `data.cause`
     * (LAST_OWNER, DEVICE_ROLE_FORBIDDEN) and role/area/reason.
     */
    access: router({
      me: desktopLocalProcedure.query(() => forwardToServer(connection, "query", "runtime.access.me")),
      overview: desktopLocalProcedure
        .input(z.object({ auditLimit: z.number().int().min(1).max(500).optional() }).strict().optional())
        .query(({ input }) => forwardToServer(connection, "query", "runtime.access.overview", input)),
      setRole: desktopLocalProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200), role: roleInput }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.access.setRole", input)),
      rename: desktopLocalProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200), label: z.string().max(120) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.access.rename", input)),
      disconnect: desktopLocalProcedure
        .input(deviceIdInput)
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.access.disconnect", input)),
      revokeDevice: desktopLocalProcedure
        .input(deviceIdInput)
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.access.revokeDevice", input)),
      revokeLockedAssistant: desktopLocalProcedure
        .input(deviceIdInput)
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.access.revokeLockedAssistant", input)),
    }),

    /**
     * The server's `runtime.team.*` (Settings → Команда): members, invitations, project access. Owner only on the
     * server (the `team` area is closed to every member); refusals keep `data.cause` (LAST_OWNER, INVITE_INVALID ...).
     */
    team: router({
      overview: desktopLocalProcedure.query(() => forwardToServer(connection, "query", "runtime.team.overview")),
      createInvite: desktopLocalProcedure
        .input(z.object({
          name: z.string().trim().min(1).max(60),
          role: z.enum(["member", "observer"]),
          terminalEnabled: z.boolean().optional(),
          ttlDays: z.union([z.literal(1), z.literal(3), z.literal(7)]).optional(),
          memberId: z.string().min(1).max(200).optional(),
        }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.team.createInvite", input)),
      revokeInvite: desktopLocalProcedure
        .input(z.object({ inviteId: z.string().min(1).max(200) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.team.revokeInvite", input)),
      updateMember: desktopLocalProcedure
        .input(z.object({ memberId: z.string().min(1).max(200), name: z.string().trim().min(1).max(60).optional(), role: z.enum(["owner", "member", "observer"]).optional(), terminalEnabled: z.boolean().optional() }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.team.updateMember", input)),
      disableMember: desktopLocalProcedure
        .input(z.object({ memberId: z.string().min(1).max(200), handover: z.enum(["owner", "pause"]).default("owner") }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.team.disableMember", input)),
      enableMember: desktopLocalProcedure
        .input(z.object({ memberId: z.string().min(1).max(200) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.team.enableMember", input)),
      setProjectAccess: desktopLocalProcedure
        .input(z.object({ projectId: z.string().min(1).max(200), access: z.enum(["owner", "all"]) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.team.setProjectAccess", input)),
      dismissTelegramBanner: desktopLocalProcedure.mutation(() => forwardToServer(connection, "mutation", "runtime.team.dismissTelegramBanner")),
    }),

    /**
     * The server's `runtime.webAccess.*` (Settings → Browsers): browsers asking to be let in, one-time codes, web
     * invitations, browser devices with their terminal switch. Owner only on the server.
     */
    webAccess: router({
      status: desktopLocalProcedure.query(() => forwardToServer(connection, "query", "runtime.webAccess.status")),
      requests: desktopLocalProcedure.query(() => forwardToServer(connection, "query", "runtime.webAccess.requests")),
      devices: desktopLocalProcedure.query(() => forwardToServer(connection, "query", "runtime.webAccess.devices")),
      approve: desktopLocalProcedure
        .input(z.object({ requestId: z.string().min(1).max(64), role: z.enum(["owner", "projects", "viewer"]).optional(), terminalEnabled: z.boolean().optional() }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.webAccess.approve", input)),
      deny: desktopLocalProcedure
        .input(z.object({ requestId: z.string().min(1).max(64) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.webAccess.deny", input)),
      createCode: desktopLocalProcedure
        .input(z.object({ role: z.enum(["owner", "projects", "viewer"]).optional(), terminalEnabled: z.boolean().optional(), ttlMinutes: z.union([z.literal(5), z.literal(10), z.literal(30)]).optional() }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.webAccess.createCode", input)),
      createInvite: desktopLocalProcedure
        .input(z.object({
          name: z.string().trim().min(1).max(60),
          role: z.enum(["member", "observer"]),
          terminalEnabled: z.boolean().optional(),
          ttlDays: z.union([z.literal(1), z.literal(3), z.literal(7)]).optional(),
          memberId: z.string().min(1).max(200).optional(),
        }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.webAccess.createInvite", input)),
      setTerminal: desktopLocalProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200), enabled: z.boolean() }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.webAccess.setTerminal", input)),
    }),

    /** Revoke a scoped agent token (`runtime.agentTokens.revoke`, owner only on the server). */
    agentTokens: router({
      revoke: desktopLocalProcedure
        .input(z.object({ tokenId: z.string().min(1).max(200) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.agentTokens.revoke", input)),
    }),

    /** Keys of the server's model API (`runtime.modelApi.*`, owner only on the server). */
    modelApi: router({
      overview: desktopLocalProcedure.query(() => forwardToServer(connection, "query", "runtime.modelApi.overview")),
      create: desktopLocalProcedure
        .input(z.object({ name: z.string().trim().min(1).max(120), models: z.array(z.string().max(300)).min(1).max(50), dailyLimit: z.number().int().min(1) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.modelApi.create", input)),
      update: desktopLocalProcedure
        .input(z.object({ tokenId: z.string().min(1).max(200), models: z.array(z.string().max(300)).min(1).max(50), dailyLimit: z.number().int().min(1) }).strict())
        .mutation(({ input }) => forwardToServer(connection, "mutation", "runtime.modelApi.update", input)),
    }),

    /** The server's `runtime.events` stream (replay, then live), for diagnostics. */
    serverEvents: desktopLocalProcedure
      .input(
        z
          .object({
            afterSeq: z.number().int().nonnegative().default(0),
            channels: z.array(z.string().min(1)).max(256).optional(),
          })
          .default({}),
      )
      .subscription(({ input }) => {
        const client = requireServerClient(connection)
        return observable<unknown>((emit) => {
          const subscription = client.subscription("runtime.events", input, {
            onData: (value) => emit.next(value),
            onError: (error) => emit.error(toForwardedError(error)),
            onComplete: () => emit.complete(),
          })
          return () => subscription.unsubscribe()
        })
      }),
  })
}

export type RuntimeTargetRouter = ReturnType<typeof createRuntimeTargetRouter>
