/**
 * `runtime.*` procedures of the headless server (server-runtime slice S7).
 * Server-only: the desktop never mounts this router locally; it reaches it
 * over the authenticated transport with its device identity.
 */
import { TRPCError } from "@trpc/server"
import { observable } from "@trpc/server/observable"
import { z } from "zod"
import { publicProcedure, router, type CallerIdentity } from "../main/lib/trpc"
import type { ReplayableEventSink, SequencedRuntimeEvent } from "../main/runtime/events"
import type { ServerHealth } from "../shared/server-protocol"
import { AGENT_SCOPE_NAMES } from "../shared/agent-scopes"
import type { AgentTokenRegistry } from "./agent-tokens"
import { DeviceAccessError, type DeviceRegistry } from "./auth"
import type { LiveSession } from "./http"
import { tm } from "../main/lib/i18n"
import {
  AREA_ACCESS_LEVELS,
  DEVICE_AREAS,
  DEVICE_FILE_SCOPES,
  DEVICE_ROLE_PRESETS,
  deviceMayReceiveEvent,
  isOwnerRole,
  normalizeRole,
  permissionsOf,
  type DeviceRole,
} from "../shared/device-roles"
import type { LockedAssistantTokenRegistry } from "./locked-assistant-tokens"
import { resolveLockedAssistantSubChat } from "./locked-assistant-subchat"
import { DEVICE_EVENT_CHANNEL_AREAS } from "../shared/device-role-map"
import { deviceRoleForbidden } from "../main/lib/trpc/device-access"
import { deviceScopeOf, isPathInScope } from "../main/lib/device-file-scope"
import { AGENT_VIEWER, eventHiddenFrom, viewerOf } from "../main/lib/project-visibility"
import { encodeInviteLink, memberAreaSummary, type InviteLinkPayload } from "../shared/members"
import { MemberError, type MemberStore } from "./members"
import type { WebAuthService } from "./web/web-auth"
import { createWebAccessProcedures } from "./web/web-router"
import { getModelCatalog } from "../main/lib/models/config"
import { listApiModels } from "./model-api-engines"
import { MODEL_API_MAX_DAILY, MODEL_API_SCOPE, readModelKey, writeModelKey } from "./model-api-keys"
import { nativeTranscripts } from "../main/lib/transcripts/moved"
import { getSqlite } from "../main/lib/db"
import { nativeRunEvents } from "../main/lib/runs/event-log-native"
import { nativeStatus, NATIVE_FEATURES, NATIVE_MODES, setNativeSwitches, warmNativeCore, type NativeFeature, type NativeMode } from "../main/lib/native"

export interface RuntimeRouterDeps {
  registry: DeviceRegistry
  /** People and invitations (`runtime.team.*`); absent = the team procedures answer NOT_IMPLEMENTED. */
  members?: MemberStore
  /**
   * What an invitation link carries about this server (address, SSH port, host-key fingerprint), or null when the
   * server is not set up for enrolment (`GORA_PAIR_HOST` / `GORA_PAIR_HOST_FINGERPRINT`).
   */
  inviteConnection?: () => Pick<InviteLinkPayload, "host" | "sshPort" | "hostFingerprint"> | null
  /** Browser access (`runtime.webAccess.*`, ./web/); absent = the web module is off (`status` says so, the rest answer PRECONDITION_FAILED). */
  web?: WebAuthService
  /** Public addresses of the model API, for Settings (`./model-api-http.ts`). */
  modelApiUrls?: readonly string[]
  /** Scoped agent tokens (`runtime.agentTokens.*`); absent = the procedures answer NOT_IMPLEMENTED. */
  agentTokens?: AgentTokenRegistry
  /** A phone's lock-screen tokens (`runtime.lockedAssistant.*`); absent = NOT_IMPLEMENTED. */
  lockedAssistantTokens?: LockedAssistantTokenRegistry
  health: () => ServerHealth
  /** The server's replayable event sink (`runtime.events` subscription). */
  events: ReplayableEventSink
  /**
   * The verified transfer this profile was created by (hub_runtime key
   * "transfer:id", written by the transfer plan), or null. The desktop
   * compares it with its local fence before carrying UI state over (5.2).
   */
  transferId?: () => string | null
  /**
   * Live sessions of the transport (created after the router, hence a
   * getter); absent or undefined = no session list and «disconnect» answers
   * NOT_IMPLEMENTED.
   */
  sessions?: () => { listSessions(): LiveSession[]; disconnectDevice(deviceId: string): number } | undefined
}

/** Messages of the `runtime.events` subscription: one replay, then live events. */
export type RuntimeEventsMessage =
  | { type: "replay"; events: SequencedRuntimeEvent[]; gap: boolean; lastSeq: number }
  | { type: "event"; event: SequencedRuntimeEvent }

/** Only a bootstrapped device (the owner's desktop) manages agent tokens. */
const deviceProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity.kind !== "device") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Agent tokens are managed by a paired device" })
  }
  return next()
})

function requireAgentTokens(deps: RuntimeRouterDeps): AgentTokenRegistry {
  if (!deps.agentTokens) throw new TRPCError({ code: "NOT_IMPLEMENTED", message: "Agent tokens are not enabled on this server" })
  return deps.agentTokens
}

function requireLockedTokens(deps: RuntimeRouterDeps): LockedAssistantTokenRegistry {
  if (!deps.lockedAssistantTokens) throw new TRPCError({ code: "NOT_IMPLEMENTED", message: "Locked-assistant tokens are not enabled on this server" })
  return deps.lockedAssistantTokens
}

const modelKeyLimits = {
  models: z.array(z.string().min(3).max(300)).min(1).max(50),
  dailyLimit: z.number().int().min(1).max(MODEL_API_MAX_DAILY),
}

const callerDeviceId = (identity: CallerIdentity) => (identity.kind === "device" ? identity.deviceId : "")

const areaLevel = z.enum(AREA_ACCESS_LEVELS)
const nativeSwitch = z.enum(NATIVE_MODES as unknown as [NativeMode, ...NativeMode[]]).optional()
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
            personal: areaLevel,
            team: areaLevel,
            settings: areaLevel,
            devices: areaLevel,
            mac: areaLevel,
            vault: areaLevel,
          } satisfies Record<(typeof DEVICE_AREAS)[number], typeof areaLevel>)
          .strict(),
        fileScope: z.enum(DEVICE_FILE_SCOPES),
      })
      .strict()
      .optional(),
  })
  .strict()

/**
 * Device management is the owner's (also enforced by the role map, which
 * makes every `devices` write owner-only): a restricted device never changes
 * roles, renames, disconnects or revokes, so it cannot grant itself more.
 * Direct callers without a role (tests, internal) count as the owner.
 */
const ownerDeviceProcedure = publicProcedure.use(({ ctx, next }) => {
  if (ctx.identity.kind !== "device") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Devices are managed by a paired owner device" })
  }
  if (ctx.deviceRoleValue && !isOwnerRole(ctx.deviceRoleValue)) throw deviceRoleForbidden(ctx.deviceRoleValue, "owner-only", "devices")
  return next()
})

function requireMembers(deps: RuntimeRouterDeps): MemberStore {
  if (!deps.members) throw new TRPCError({ code: "NOT_IMPLEMENTED", message: "The team is not enabled on this server" })
  return deps.members
}

function memberError(error: unknown): never {
  if (error instanceof MemberError) {
    const code = error.code === "unknown-member" || error.code === "unknown-project" ? "NOT_FOUND" : error.code === "last-owner" || error.code === "owner-protected" ? "PRECONDITION_FAILED" : "BAD_REQUEST"
    throw new TRPCError({ code, message: tm(`srvConnection.team.errors.${error.code}`), cause: Object.assign(new Error(error.code), { procedureErrorData: { cause: error.code.toUpperCase().replace(/-/g, "_") } }) })
  }
  throw error
}

function accessError(error: unknown): never {
  if (error instanceof DeviceAccessError) {
    if (error.code === "unknown-device") throw new TRPCError({ code: "NOT_FOUND", message: tm("srvConnection.access.unknownDevice") })
    if (error.code === "revoked") throw new TRPCError({ code: "BAD_REQUEST", message: tm("srvConnection.access.revokedDevice") })
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.access.lastOwner"), cause: Object.assign(new Error("last owner"), { procedureErrorData: { cause: "LAST_OWNER" } }) })
  }
  throw error
}

export function createRuntimeRouter(deps: RuntimeRouterDeps) {
  const deviceView = (device: ReturnType<DeviceRegistry["list"]>[number], identity: CallerIdentity, sessions: LiveSession[]) => ({
    ...device,
    permissions: permissionsOf(device.role),
    current: identity.kind === "device" && identity.deviceId === device.id,
    sessions: sessions.filter((session) => session.kind === "device" && session.ownerId === device.id),
  })
  const liveSessions = (): LiveSession[] => deps.sessions?.()?.listSessions() ?? []

  return router({
    /**
     * Roles and sessions of paired devices (the settings devices & access screen,
     * the phone's device screen). Role changes, renames, «disconnect now» and
     * revocations are owner-only and recorded in the audit list.
     */
    access: router({
      /** The calling device's own role (every device may ask). */
      me: publicProcedure.query(({ ctx }) => {
        if (ctx.identity.kind !== "device") return { kind: ctx.identity.kind, deviceId: null, role: null, permissions: null, isOwner: false, member: null }
        const role: DeviceRole = ctx.deviceRoleValue ?? deps.registry.roleOf(ctx.identity.deviceId) ?? { preset: "owner" }
        // The person behind the device: the interface picks its member layout from this (the server refuses the rest on its own).
        const memberRef = ctx.memberValue ?? deps.registry.memberOf(ctx.identity.deviceId)
        const member = memberRef ? deps.members?.get(memberRef.id) ?? null : null
        return {
          kind: "device" as const, deviceId: ctx.identity.deviceId, role, permissions: permissionsOf(role), isOwner: isOwnerRole(role),
          member: member ? { id: member.id, name: member.name, role: member.role, tourDone: member.tourDoneAt !== null } : null,
        }
      }),
      /** Devices with role and live sessions, tokens, the audit list. */
      overview: publicProcedure
        .input(z.object({ auditLimit: z.number().int().min(1).max(500).optional() }).strict().optional())
        .query(({ ctx, input }) => {
          const sessions = liveSessions()
          const devices = deps.registry.list().map((device) => deviceView(device, ctx.identity, sessions))
          const agentTokens = deps.agentTokens?.list() ?? []
          const lockedAssistant = deps.lockedAssistantTokens?.listActive() ?? []
          return {
            devices,
            agentTokens: agentTokens.map((token) => ({
              ...token,
              sessions: sessions.filter((session) => session.kind === "agent" && session.ownerId === token.id),
            })),
            lockedAssistant: lockedAssistant.map((token) => ({
              ...token,
              sessions: sessions.filter((session) => session.kind === "agent" && session.ownerId === token.id),
            })),
            audit: deps.registry.listAudit(input?.auditLimit ?? 100),
            ownerCount: deps.registry.countActiveOwners(),
            sessionsAvailable: Boolean(deps.sessions?.()),
          }
        }),
      audit: publicProcedure
        .input(z.object({ limit: z.number().int().min(1).max(500).optional() }).strict().optional())
        .query(({ input }) => deps.registry.listAudit(input?.limit ?? 100)),
      setRole: ownerDeviceProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200), role: roleInput }).strict())
        .mutation(({ ctx, input }) => {
          try {
            const device = deps.registry.setRole(input.deviceId, normalizeRole(input.role.preset, input.role.permissions), callerDeviceId(ctx.identity) || null)
            return { ...device, permissions: permissionsOf(device.role) }
          } catch (error) {
            return accessError(error)
          }
        }),
      rename: ownerDeviceProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200), label: z.string().max(120) }).strict())
        .mutation(({ ctx, input }) => {
          const label = input.label.replace(/[\u0000-\u001f\u007f]/g, "").trim()
          if (!label) throw new TRPCError({ code: "BAD_REQUEST", message: tm("srvConnection.access.labelRequired") })
          try {
            return deps.registry.rename(input.deviceId, label, callerDeviceId(ctx.identity) || null)
          } catch (error) {
            return accessError(error)
          }
        }),
      /** "Disconnect now": close the device's live sessions; the pairing stays. */
      disconnect: ownerDeviceProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200) }).strict())
        .mutation(({ ctx, input }) => {
          const sessions = deps.sessions?.()
          if (!sessions) throw new TRPCError({ code: "NOT_IMPLEMENTED", message: "Sessions are not available on this server" })
          const device = deps.registry.get(input.deviceId)
          if (!device) throw new TRPCError({ code: "NOT_FOUND", message: tm("srvConnection.access.unknownDevice") })
          deps.registry.recordAudit({ actorDeviceId: callerDeviceId(ctx.identity) || null, action: "disconnected", targetKind: "device", targetId: input.deviceId, detail: { label: device.label } })
          const closed = sessions.disconnectDevice(input.deviceId)
          return { deviceId: input.deviceId, closed, self: callerDeviceId(ctx.identity) === input.deviceId }
        }),
      /** "Revoke": unpair. The last owner cannot be revoked. */
      revokeDevice: ownerDeviceProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200) }).strict())
        .mutation(({ ctx, input }) => {
          try {
            const revoked = deps.registry.revokeGuarded(input.deviceId, callerDeviceId(ctx.identity) || null)
            return { deviceId: input.deviceId, revoked, alreadyRevoked: !revoked, self: callerDeviceId(ctx.identity) === input.deviceId }
          } catch (error) {
            return accessError(error)
          }
        }),
      /** Revoke a phone's lock-screen token. */
      revokeLockedAssistant: ownerDeviceProcedure
        .input(z.object({ deviceId: z.string().min(1).max(200) }).strict())
        .mutation(({ ctx, input }) => {
          const revoked = requireLockedTokens(deps).revokeForDevice(input.deviceId)
          if (revoked > 0) {
            deps.registry.recordAudit({ actorDeviceId: callerDeviceId(ctx.identity) || null, action: "revoked", targetKind: "locked-assistant-token", targetId: input.deviceId, detail: null })
          }
          return { deviceId: input.deviceId, revoked }
        }),
    }),

    /**
     * The team page (Settings → Команда): members, invitations, project access. The owner's only: the `team` area is
     * closed to every member, and the writes are owner-only. The invitation link carries no role (it stays on the
     * server) and its code is shown once.
     */
    team: router({
      overview: ownerDeviceProcedure.query(({ ctx }) => {
        const members = requireMembers(deps)
        const me = ctx.memberValue ? members.get(ctx.memberValue.id) : members.owner()
        return {
          me: me ? { id: me.id, name: me.name } : null,
          members: members.list().map((member) => ({ ...member, areas: memberAreaSummary(member.role, member.terminalEnabled) })),
          invites: members.pendingInvites(),
          license: members.license(),
          telegram: members.telegramBroadAccess(),
          projects: members.projectAccessList(),
          invitesAvailable: Boolean(deps.inviteConnection?.()),
          ownerNameMissing: members.ownerNameMissing(),
        }
      }),
      createInvite: ownerDeviceProcedure
        .input(z.object({
          name: z.string().trim().min(1).max(60),
          role: z.enum(["member", "observer"]),
          terminalEnabled: z.boolean().optional(),
          ttlDays: z.union([z.literal(1), z.literal(3), z.literal(7)]).optional(),
          /** Re-invite an existing person (a disabled one, or one whose link expired) instead of adding another. */
          memberId: z.string().min(1).max(200).optional(),
        }).strict())
        .mutation(({ ctx, input }) => {
          const members = requireMembers(deps)
          const connection = deps.inviteConnection?.() ?? null
          if (!connection) throw new TRPCError({ code: "PRECONDITION_FAILED", message: tm("srvConnection.team.errors.invitesUnavailable"), cause: Object.assign(new Error("invites unavailable"), { procedureErrorData: { cause: "INVITES_UNAVAILABLE" } }) })
          try {
            const actor = ctx.memberValue?.id ?? members.owner()?.id ?? null
            const created = members.createInvite({ ...input, createdBy: actor })
            deps.registry.recordAudit({ actorDeviceId: callerDeviceId(ctx.identity) || null, action: "invite-created", targetKind: "member", targetId: created.member.id, detail: { inviteId: created.invite.id, role: created.member.role, expiresAt: created.invite.expiresAt } })
            const owner = actor ? members.get(actor) : null
            const link = encodeInviteLink({ ...connection, code: created.code, inviter: owner?.name ?? "", title: "Gora" })
            return { inviteId: created.invite.id, memberId: created.member.id, memberName: created.member.name, expiresAt: created.invite.expiresAt, link }
          } catch (error) {
            return memberError(error)
          }
        }),
      revokeInvite: ownerDeviceProcedure.input(z.object({ inviteId: z.string().min(1).max(200) }).strict()).mutation(({ ctx, input }) => {
        const members = requireMembers(deps)
        const invite = members.getInvite(input.inviteId)
        const revoked = members.revokeInvite(input.inviteId)
        if (revoked && invite) deps.registry.recordAudit({ actorDeviceId: callerDeviceId(ctx.identity) || null, action: "invite-revoked", targetKind: "member", targetId: invite.memberId, detail: { inviteId: invite.id } })
        return { inviteId: input.inviteId, revoked }
      }),
      updateMember: ownerDeviceProcedure
        .input(z.object({ memberId: z.string().min(1).max(200), name: z.string().trim().min(1).max(60).optional(), role: z.enum(["owner", "member", "observer"]).optional(), terminalEnabled: z.boolean().optional() }).strict())
        .mutation(({ ctx, input }) => {
          try {
            return requireMembers(deps).update(input.memberId, { name: input.name, role: input.role, terminalEnabled: input.terminalEnabled }, ctx.memberValue?.id ?? null)
          } catch (error) {
            return memberError(error)
          }
        }),
      /** «Отключить»: devices revoked, keys removed, Telegram unlinked, tasks stopped; scheduled ones go to the owner or pause. */
      disableMember: ownerDeviceProcedure
        .input(z.object({ memberId: z.string().min(1).max(200), handover: z.enum(["owner", "pause"]).default("owner") }).strict())
        .mutation(({ ctx, input }) => {
          try {
            const summary = requireMembers(deps).disable(input.memberId, { handover: input.handover, actorMemberId: ctx.memberValue?.id ?? null })
            // A disabled member's open connections close now, not at their next call.
            for (const device of deps.registry.list()) if (device.memberId === input.memberId) deps.sessions?.()?.disconnectDevice(device.id)
            return { memberId: input.memberId, ...summary }
          } catch (error) {
            return memberError(error)
          }
        }),
      enableMember: ownerDeviceProcedure.input(z.object({ memberId: z.string().min(1).max(200) }).strict()).mutation(({ ctx, input }) => {
        try {
          return requireMembers(deps).enable(input.memberId, ctx.memberValue?.id ?? null)
        } catch (error) {
          return memberError(error)
        }
      }),
      /** «Только я» / «Все участники» for one project. */
      setProjectAccess: ownerDeviceProcedure
        .input(z.object({ projectId: z.string().min(1).max(200), access: z.enum(["owner", "all"]) }).strict())
        .mutation(({ input }) => {
          try {
            requireMembers(deps).setProjectAccess(input.projectId, input.access)
            return { projectId: input.projectId, access: input.access }
          } catch (error) {
            return memberError(error)
          }
        }),
      dismissTelegramBanner: ownerDeviceProcedure.mutation(() => {
        requireMembers(deps).dismissTelegramBanner()
        return { dismissed: true }
      }),
    }),

    /** Browser access: requests to approve, one-time codes, invitations by link, browser devices (./web/web-router.ts). Owner only. */
    webAccess: router(createWebAccessProcedures({ web: deps.web, members: deps.members, registry: deps.registry }, ownerDeviceProcedure, callerDeviceId)),

    /**
     * The calling phone's lock-screen credential (`./locked-assistant-tokens.ts`).
     * Only the paired device itself (its device token, i.e. unlocked) manages it.
     * `issue` also rotates: the device's earlier token stops working at once.
     */
    lockedAssistant: router({
      status: deviceProcedure.query(({ ctx }) => {
        const record = requireLockedTokens(deps).activeForDevice(callerDeviceId(ctx.identity))
        return record ? { active: true as const, tokenId: record.id, subChatId: record.subChatId, createdAt: record.createdAt, lastSeenAt: record.lastSeenAt } : { active: false as const }
      }),
      issue: deviceProcedure
        .input(z.object({ subChatId: z.string().min(1).max(200).optional() }).default({}))
        .mutation(({ input, ctx }) => {
          const registry = requireLockedTokens(deps)
          // The lock-screen assistant is a Hub conversation: a restricted device needs the hub in full.
          if (ctx.deviceRoleValue && !isOwnerRole(ctx.deviceRoleValue) && permissionsOf(ctx.deviceRoleValue).areas.hub !== "full") {
            throw deviceRoleForbidden(ctx.deviceRoleValue, permissionsOf(ctx.deviceRoleValue).areas.hub === "none" ? "area" : "read-only", "hub")
          }
          const subChat = resolveLockedAssistantSubChat(input.subChatId)
          const { token, record } = registry.issue({ deviceId: callerDeviceId(ctx.identity), subChatId: subChat.subChatId })
          deps.registry.recordAudit({ actorDeviceId: callerDeviceId(ctx.identity) || null, action: "token-created", targetKind: "locked-assistant-token", targetId: record.id, detail: { subChatId: record.subChatId } })
          return { token, tokenId: record.id, chatId: subChat.chatId, subChatId: record.subChatId, createdAt: record.createdAt }
        }),
      revoke: deviceProcedure.mutation(({ ctx }) => ({ revoked: requireLockedTokens(deps).revokeForDevice(callerDeviceId(ctx.identity)) })),
    }),

    /**
     * Scoped, revocable tokens for automation (`gora` CLI). `create` returns
     * the token exactly once; `list` never returns tokens or hashes.
     */
    agentTokens: router({
      scopes: deviceProcedure.query(() => AGENT_SCOPE_NAMES),
      create: ownerDeviceProcedure
        .input(
          z.object({
            name: z.string().trim().min(1).max(120),
            scopes: z.array(z.string().min(1)).max(32).optional(),
            ttlDays: z.number().positive().max(3650).optional(),
            /** Issue the token inside a project (a private project's token stays in it and its grants). */
            projectId: z.string().min(1).max(200).optional(),
          }),
        )
        .mutation(({ input, ctx }) => {
          const registry = requireAgentTokens(deps)
          try {
            const { token, record } = registry.create({
              name: input.name,
              scopes: input.scopes,
              createdBy: ctx.identity.kind === "device" ? ctx.identity.deviceId : "unknown",
              ttlMs: input.ttlDays ? input.ttlDays * 86_400_000 : null,
              projectId: input.projectId ?? null,
            })
            deps.registry.recordAudit({ actorDeviceId: callerDeviceId(ctx.identity) || null, action: "token-created", targetKind: "agent-token", targetId: record.id, detail: { name: input.name, scopes: [...record.scopes] } })
            return { token, ...record }
          } catch (error) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : String(error) })
          }
        }),
      list: deviceProcedure.query(() => requireAgentTokens(deps).list()),
      revoke: ownerDeviceProcedure.input(z.object({ tokenId: z.string().min(1) })).mutation(({ input, ctx }) => {
        const registry = requireAgentTokens(deps)
        const existing = registry.get(input.tokenId)
        if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Unknown agent token" })
        const revoked = registry.revoke(input.tokenId)
        if (revoked) {
          deps.registry.recordAudit({ actorDeviceId: callerDeviceId(ctx.identity) || null, action: "revoked", targetKind: "agent-token", targetId: input.tokenId, detail: { name: (existing as { name?: string }).name ?? null } })
        }
        return { tokenId: input.tokenId, revoked, alreadyRevoked: !revoked }
      }),
    }),

    /** Keys of the model API (`./model-api-http.ts`): `/v1/chat/completions` for the owner's own services. Revoked like any agent token. */
    modelApi: router({
      overview: ownerDeviceProcedure.query(async () => {
        const keys = requireAgentTokens(deps).list()
          .filter((token) => token.revokedAt === null && token.scopes.includes(MODEL_API_SCOPE))
          .map((token) => ({ id: token.id, name: token.name, createdAt: token.createdAt, lastSeenAt: token.lastSeenAt, ...(readModelKey(token.id) ?? { models: [], dailyLimit: 0, usedToday: 0 }) }))
        return { urls: deps.modelApiUrls ?? [], models: listApiModels(await getModelCatalog()), keys }
      }),
      create: ownerDeviceProcedure
        .input(z.object({ name: z.string().trim().min(1).max(120), ...modelKeyLimits }).strict())
        .mutation(({ input, ctx }) => {
          const createdBy = callerDeviceId(ctx.identity)
          const { token, record } = requireAgentTokens(deps).create({ name: input.name, scopes: [MODEL_API_SCOPE], createdBy: createdBy || "unknown" })
          writeModelKey(record.id, { models: input.models, dailyLimit: input.dailyLimit })
          deps.registry.recordAudit({ actorDeviceId: createdBy || null, action: "token-created", targetKind: "agent-token", targetId: record.id, detail: { name: input.name, scopes: record.scopes } })
          return { token, id: record.id }
        }),
      update: ownerDeviceProcedure
        .input(z.object({ tokenId: z.string().min(1).max(200), ...modelKeyLimits }).strict())
        .mutation(({ input }) => {
          if (!readModelKey(input.tokenId)) throw new TRPCError({ code: "NOT_FOUND", message: "Unknown model API key" })
          writeModelKey(input.tokenId, { models: input.models, dailyLimit: input.dailyLimit })
          return { tokenId: input.tokenId }
        }),
    }),

    /** Which features `gora-core` does and what it did (`../main/lib/native`). Owner only. */
    native: router({
      status: ownerDeviceProcedure.query(() => nativeStatus()),
      set: ownerDeviceProcedure
        .input(z.object(Object.fromEntries(NATIVE_FEATURES.map((feature) => [feature, nativeSwitch])) as Record<NativeFeature, typeof nativeSwitch>).strict())
        .mutation(({ input }) => {
          try {
            setNativeSwitches(input)
          } catch (error) {
            throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : String(error) })
          }
          void warmNativeCore()
          return nativeStatus()
        }),
      /** The way back for run events: those of `events.db` into `run_events` again, and the file goes. */
      restoreEvents: ownerDeviceProcedure.mutation(async () => {
        const log = nativeRunEvents()
        if (!log) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This server runs no event log of gora-core" })
        try {
          return await log.restore(getSqlite())
        } catch (error) {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: error instanceof Error ? error.message : String(error) })
        }
      }),
      /** The way back: moved transcripts (all, or one sub-chat's) into their rows again. */
      restoreTranscripts: ownerDeviceProcedure
        .input(z.object({ subChatId: z.string().optional() }).strict())
        .mutation(async ({ input }) => {
          const store = nativeTranscripts()
          if (!store) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This server runs no transcript store" })
          try {
            return await store.restore(input.subChatId)
          } catch (error) {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: error instanceof Error ? error.message : String(error) })
          }
        }),
    }),

    /**
     * The server's runtime events (what the desktop forwards to its renderer
     * via `webContents.send` in local mode): first a replay of retained events
     * after `afterSeq` (`gap: true` tells the client to resync), then live
     * events as they are published. Events addressed to one Electron window
     * are included; `windowId` is meaningless on the server and ignored.
     */
    events: publicProcedure
      .input(
        z
          .object({
            afterSeq: z.number().int().nonnegative().default(0),
            channels: z.array(z.string().min(1)).max(256).optional(),
          })
          .default({}),
      )
      .subscription(({ input, ctx }) =>
        observable<RuntimeEventsMessage>((emit) => {
          // A restricted device only hears channels its role reads (a role change closes the socket, so this stays current).
          const deviceBound = ctx.identity.kind === "device" && typeof ctx.deviceRole === "function"
          const visible = (event: SequencedRuntimeEvent) => {
            // Private projects: an agent token (or any non-device caller) is never the owner; its stream drops their events.
            if (!deviceBound) return !eventHiddenFrom(viewerOf({ identity: ctx.identity }), event.payload)
            // Re-read the role for every event: a change applies even before the socket is closed.
            const role = ctx.deviceRole?.() ?? null
            if (!role) return false
            if (isOwnerRole(role)) return true
            // Private projects exist only for the owner's devices; a member sees the projects shared with them and no others.
            if (eventHiddenFrom(viewerOf({ identity: ctx.identity, deviceRoleValue: role, member: ctx.deviceMember?.() ?? null }), event.payload)) return false
            if (!deviceMayReceiveEvent(role, Object.hasOwn(DEVICE_EVENT_CHANNEL_AREAS, event.channel) ? DEVICE_EVENT_CHANNEL_AREAS[event.channel] : undefined)) return false
            // Events that name a file: only files inside the role's scope.
            const filePath = (event.payload as { filePath?: unknown } | null)?.filePath
            if (typeof filePath === "string") {
              const permissions = permissionsOf(role)
              const scope = deviceScopeOf({ identity: ctx.identity, devicePermissions: permissions, deviceRoleValue: role })
              if (scope && !isPathInScope(filePath, scope, permissions)) return false
            }
            return true
          }
          const channels = input.channels
          // Replay and subscribe happen in the same tick, so nothing can be
          // published in between; the sequence check below guards duplicates.
          const replay = deps.events.replay(input.afterSeq, channels ? { channels } : undefined)
          let lastSeq = replay.lastSeq
          const unsubscribe = deps.events.subscribe((event) => {
            if (event.seq <= lastSeq) return
            lastSeq = event.seq
            if (channels && !channels.includes(event.channel)) return
            if (!visible(event)) return
            emit.next({ type: "event", event })
          })
          emit.next({ type: "replay", events: replay.events.filter(visible), gap: replay.gap, lastSeq: replay.lastSeq })
          return unsubscribe
        }),
      ),

    /** The identity the transport established for this call plus the server ids (and the transfer id, if any). */
    whoami: publicProcedure.query(({ ctx }) => ({
      identity: ctx.identity,
      ...deps.health(),
      transferId: deps.transferId?.() ?? null,
    })),

    /** Every device ever bootstrapped (revoked ones included); never the token hash. */
    listDevices: publicProcedure.query(({ ctx }) => {
      const sessions = liveSessions()
      return deps.registry.list().map((device) => deviceView(device, ctx.identity, sessions))
    }),

    /**
     * Revoke a device: its token is refused from now on and its live WebSocket
     * connections are closed by the transport. Revoking the calling device is
     * allowed (the call completes, then the connection drops).
     */
    revokeDevice: ownerDeviceProcedure
      .input(z.object({ deviceId: z.string().min(1) }))
      .mutation(({ input, ctx }) => {
        const existing = deps.registry.get(input.deviceId)
        if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Unknown device" })
        let revoked: boolean
        try {
          revoked = deps.registry.revokeGuarded(input.deviceId, callerDeviceId(ctx.identity) || null)
        } catch (error) {
          return accessError(error)
        }
        return {
          deviceId: input.deviceId,
          revoked,
          alreadyRevoked: !revoked,
          self: ctx.identity.kind === "device" && ctx.identity.deviceId === input.deviceId,
        }
      }),
  })
}

export type RuntimeRouter = ReturnType<typeof createRuntimeRouter>
