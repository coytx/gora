import { initTRPC, TRPCError } from "@trpc/server"
import { TRPC_ERROR_CODES_BY_KEY } from "@trpc/server/rpc"
import type { BrowserWindow } from "electron"
import superjson from "superjson"
import { isCapabilityError, type CapabilityCode } from "../../runtime/native"
import { isProcedureAllowedForScopes } from "../../../shared/agent-scopes"
import { decideDeviceProcedure, permissionsOf, type DevicePermissions, type DeviceRole } from "../../../shared/device-roles"
import { DEVICE_PROCEDURE_AREAS } from "../../../shared/device-role-map"
import { deviceRoleForbidden } from "./device-access"
import { assertDeviceInput, rawInputOf } from "./device-input-guard"
import { assertVisibleInput } from "./visibility-input-guard"
import { viewerOf } from "../project-visibility"
import type { ProcedureMeta } from "../../../shared/route-manifest"
import type { MemberRole } from "../../../shared/members"
import { slowCallLine } from "./timing"
import { beginOperation } from "../active-ops"

/**
 * Who is calling a procedure (server-runtime slice S7, plan §4.1).
 *
 *  - `local-renderer`: the desktop's own renderer over Electron IPC
 *    (`windows/main.ts` createContext); `windowId` is the BrowserWindow id of
 *    the sending webContents, null when it has no window (e.g. a webview).
 *  - `device`: a bootstrapped desktop talking to the headless server with its
 *    per-device token (`src/server/auth.ts` resolves it before any procedure).
 *  - `internal`: main-process-initiated calls (orchestrator turns, Hub tools,
 *    subagent bridge, tests); `source` names the caller for logs.
 *  - `agent`: an automation client (the `gora` CLI) with a server-issued
 *    agent token; `requireIdentity` confines it to the procedures its
 *    `scopes` grant (`src/shared/agent-scopes.ts`).
 */
export type CallerIdentity =
  | { kind: "local-renderer"; windowId: number | null }
  | { kind: "device"; deviceId: string }
  | { kind: "internal"; source: string }
  | {
      kind: "agent"
      tokenId: string
      scopes: readonly string[]
      /** Locked-assistant tokens only: the paired phone and its one lock-screen sub-chat. */
      deviceId?: string
      lockedSubChatId?: string
      /** Token issued inside a project: a private project's token reaches that project and its grants only. */
      projectId?: string
    }

const CALLER_IDENTITY_KINDS: ReadonlySet<string> = new Set(["local-renderer", "device", "internal", "agent"])

/** Structural check used by `requireIdentity`; never trusts a loose object. */
export function isCallerIdentity(value: unknown): value is CallerIdentity {
  if (!value || typeof value !== "object") return false
  const identity = value as Record<string, unknown>
  if (typeof identity.kind !== "string" || !CALLER_IDENTITY_KINDS.has(identity.kind)) return false
  switch (identity.kind) {
    case "local-renderer":
      return identity.windowId === null || typeof identity.windowId === "number"
    case "device":
      return typeof identity.deviceId === "string" && identity.deviceId.length > 0
    case "internal":
      return typeof identity.source === "string" && identity.source.length > 0
    case "agent":
      return (
        typeof identity.tokenId === "string" &&
        identity.tokenId.length > 0 &&
        Array.isArray(identity.scopes) &&
        identity.scopes.every((scope) => typeof scope === "string") &&
        (identity.deviceId === undefined || typeof identity.deviceId === "string") &&
        (identity.lockedSubChatId === undefined || typeof identity.lockedSubChatId === "string") &&
        (identity.projectId === undefined || typeof identity.projectId === "string")
      )
    default:
      return false
  }
}

/**
 * Context passed to all tRPC procedures
 */
export interface Context {
  /** Required: `publicProcedure` refuses to run without a valid identity. */
  identity: CallerIdentity
  getWindow: () => BrowserWindow | null
  /**
   * Device calls over the server transport: the device's current role (null
   * once it is revoked). Absent for other identities and for direct callers
   * (tests), which keep owner rights.
   */
  deviceRole?: () => DeviceRole | null
  /** Set by `requireIdentity` for device calls: the role's effective permissions (path checks read it). */
  devicePermissions?: DevicePermissions
  /** Set by `requireIdentity` for device calls: the role itself (for error messages). */
  deviceRoleValue?: DeviceRole
  /** Device calls over the server transport: the member the device belongs to (null: none, e.g. a bare test handle). */
  deviceMember?: () => { id: string; role: MemberRole } | null
  /** Set by `requireIdentity` for device calls: the member behind the device (the visibility rules read it). */
  memberValue?: { id: string; role: MemberRole } | null
}

let headlessWindowGetter: Context["getWindow"] = () => null

/**
 * How main-process-initiated procedure calls (project orchestrator turns)
 * resolve a window. The desktop shell registers the live-window lookup at
 * startup; a headless server keeps the default (no window).
 */
export function setHeadlessWindowGetter(getWindow: Context["getWindow"]): void {
  headlessWindowGetter = getWindow
}

/**
 * Context for procedure calls that do not originate from a renderer or a
 * device: an explicit internal identity naming the caller.
 */
export function createHeadlessContext(source = "main-process"): Context {
  return {
    identity: { kind: "internal", source },
    getWindow: () => headlessWindowGetter(),
  }
}

/**
 * Context for the desktop's own renderer over Electron IPC. The shell passes
 * the focused-window lookup and the id of the window that sent the request.
 */
export function createLocalRendererContext(options: {
  getWindow: Context["getWindow"]
  windowId: number | null
}): Context {
  return {
    identity: { kind: "local-renderer", windowId: options.windowId },
    getWindow: options.getWindow,
  }
}

/**
 * The capability a procedure failed on, if the failure (or one of its causes)
 * is a runtime `CapabilityError`. tRPC wraps thrown errors, so look at `cause`.
 */
export function capabilityFromError(error: unknown): CapabilityCode | null {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (isCapabilityError(current)) return current.capability
    current = (current as { cause?: unknown }).cause
  }
  return null
}

/**
 * Extra `data` fields a procedure wants the client to see on its error shape
 * (server-runtime slice S9). The desktop facade throws
 * `new TRPCError({ code, message, cause: new ProcedureErrorData({...}) })`
 * to surface `cause: "SERVER_OFFLINE"`, or the `capability`/`cause` fields a
 * server error already carried, without changing the TRPCError contract.
 * Only the allow-listed keys below reach the renderer.
 */
export class ProcedureErrorData extends Error {
  readonly procedureErrorData: Readonly<Record<string, unknown>>

  constructor(data: Record<string, unknown>, message?: string) {
    super(message ?? "Procedure error data")
    this.name = "ProcedureErrorData"
    this.procedureErrorData = data
  }
}

const PROCEDURE_ERROR_DATA_KEYS = ["cause", "capability", "remote", "role", "area", "reason"] as const

/** The allow-listed extra data found on the error's cause chain, or null. */
export function procedureErrorDataFromError(error: unknown): Record<string, unknown> | null {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth += 1) {
    const candidate = current as { procedureErrorData?: unknown; cause?: unknown }
    if (candidate.procedureErrorData && typeof candidate.procedureErrorData === "object") {
      const source = candidate.procedureErrorData as Record<string, unknown>
      const picked: Record<string, unknown> = {}
      for (const key of PROCEDURE_ERROR_DATA_KEYS) {
        if (source[key] !== undefined) picked[key] = source[key]
      }
      return picked
    }
    current = candidate.cause
  }
  return null
}

/**
 * Initialize tRPC with context, procedure metadata (`runsOn`, see
 * src/shared/route-manifest.ts) and the superjson transformer.
 */
const t = initTRPC.context<Context>().meta<ProcedureMeta>().create({
  transformer: superjson,
  // Subscriptions only over WebSocket (and Electron IPC): an HTTP (SSE)
  // stream is not tracked per device, so it would outlive a role change,
  // «disconnect now» or a revocation.
  sse: { enabled: false },
  errorFormatter({ shape, error }) {
    // A runtime that cannot do something (e.g. a headless server asked to open
    // a native dialog) is a failed precondition, not an internal error: the
    // client can react to `data.capability`.
    const capability = capabilityFromError(error)
    const extra = procedureErrorDataFromError(error)
    return {
      ...shape,
      ...(capability && { code: TRPC_ERROR_CODES_BY_KEY.PRECONDITION_FAILED }),
      data: {
        ...shape.data,
        ...extra,
        ...(capability && {
          code: "PRECONDITION_FAILED" as const,
          httpStatus: 412,
          capability,
        }),
        stack: process.env.NODE_ENV === "development" ? error.stack : undefined,
      },
    }
  },
})

/**
 * Export reusable router and procedure helpers
 */
export const router = t.router
export const mergeRouters = t.mergeRouters
export const middleware = t.middleware

/**
 * Structural guarantee of plan §4.1: no procedure body runs unless the
 * transport that built the context established who is calling. The Electron
 * IPC handler sets `local-renderer`, the server's HTTP/WS adapters resolve a
 * device token to `device` (or throw before reaching here), and main-process
 * callers use `createHeadlessContext()`. A context without an identity (or
 * with a malformed one) is refused with UNAUTHORIZED.
 */
export const requireIdentity = middleware(async ({ ctx, path, next, getRawInput }) => {
  const identity = (ctx as Partial<Context>).identity
  if (!isCallerIdentity(identity)) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Caller identity is required" })
  }
  // Agent tokens reach only what their scopes grant, on every transport.
  if (identity.kind === "agent" && !isProcedureAllowedForScopes(path, identity.scopes)) {
    throw new TRPCError({ code: "FORBIDDEN", message: `Agent token scopes do not allow ${path}` })
  }
  // Devices (and a phone's lock-screen token, bound to its device) reach what
  // the device's role grants (src/shared/device-roles.ts). The role is read on
  // every call, so a change applies to open connections too.
  const deviceBound = identity.kind === "device" || (identity.kind === "agent" && Boolean(identity.deviceId))
  if (deviceBound && typeof (ctx as Partial<Context>).deviceRole === "function") {
    const role = (ctx as Context).deviceRole!()
    if (!role) throw new TRPCError({ code: "UNAUTHORIZED", message: "A valid device token is required" })
    const spec = Object.hasOwn(DEVICE_PROCEDURE_AREAS, path) ? DEVICE_PROCEDURE_AREAS[path] : undefined
    const decision = decideDeviceProcedure(role, spec)
    if (!decision.allowed) throw deviceRoleForbidden(role, decision.reason, decision.area)
    const devicePermissions = permissionsOf(role)
    const member = (ctx as Context).deviceMember?.() ?? null
    if (role.preset !== "owner") {
      const rawInput = await rawInputOf(getRawInput)
      assertDeviceInput({ identity, devicePermissions, deviceRoleValue: role }, path, spec, rawInput)
      // Private projects exist only for the owner: a restricted device (or its lock-screen token) sees none.
      assertVisibleInput(viewerOf({ identity, deviceRoleValue: role, member }), path, rawInput)
    } else {
      // The lock-screen token of an owner's phone is an agent, not the owner: it sees no private project either. An owner
      // device that has not entered the private-projects code is held to the same rule until it does.
      const viewer = viewerOf({ identity, deviceRoleValue: role, member })
      if (!viewer.owner) assertVisibleInput(viewer, path, await rawInputOf(getRawInput))
    }
    return next({ ctx: { devicePermissions, deviceRoleValue: role, memberValue: member } })
  }
  // Agent tokens and Hub-side internal callers: private projects are hidden, ids and paths asserted.
  const viewer = viewerOf({ identity })
  if (!viewer.owner) assertVisibleInput(viewer, path, await rawInputOf(getRawInput))
  return next()
})

/**
 * Names every query or mutation that took 100 ms or longer, with its duration
 * and approximate result size (timing.ts). Subscriptions are streams: skipped.
 */
export const logSlowCalls = middleware(async ({ path, type, next }) => {
  if (type === "subscription") return next()
  const startedAt = performance.now()
  const endOperation = beginOperation(`${type} ${path}`)
  let result: Awaited<ReturnType<typeof next>>
  try {
    result = await next()
  } finally {
    endOperation()
  }
  const line = slowCallLine({
    path, type,
    durationMs: performance.now() - startedAt,
    ok: result.ok,
    data: result.ok ? result.data : undefined,
  })
  if (line) console.log(line)
  return result
})

export const publicProcedure = t.procedure.use(logSlowCalls).use(requireIdentity)

/**
 * A procedure that only runs on this Mac (native dialogs, Finder, the runtime
 * target). The server never publishes it; the desktop facade keeps the
 * original procedure whatever the target.
 */
export const desktopLocalProcedure = publicProcedure.meta({ runsOn: "desktop-local" })

/**
 * A procedure with a desktop half (src/main/server-connection/split) in front
 * of a server call. The server publishes it only when SPLIT_SERVER_HALVES
 * lists it (its own body is the server half).
 */
export const splitProcedure = publicProcedure.meta({ runsOn: "split" })

/**
 * Middleware to log procedure calls
 */
export const loggerMiddleware = middleware(async ({ path, type, next }) => {
  const start = Date.now()
  const result = await next()
  const duration = Date.now() - start
  console.log(`[tRPC] ${type} ${path} - ${duration}ms`)
  return result
})

/**
 * Procedure with logging
 */
export const loggedProcedure = publicProcedure.use(loggerMiddleware)
