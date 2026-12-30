/**
 * Device-bound API credentials of the headless server (server-runtime slice
 * S7, plan §4.1).
 *
 * A device is created by the bootstrap flow (`./bootstrap.ts`) and receives a
 * token once: 32 random bytes, base64url. The server stores only
 * `sha256(token)` in `api_devices` (migration 0038) and compares hashes in
 * constant time. Revoking a device marks the row; the token is refused on the
 * very next HTTP request and the device's live WebSocket connections are
 * closed by the transport (`./http.ts` listens to `onRevoked`).
 *
 * Tokens never appear in URLs or logs: only `Authorization: Bearer` (HTTP)
 * and `connectionParams.token` (WS) carry them, and nothing here prints them.
 */
import { TRPCError } from "@trpc/server"
import type Database from "better-sqlite3"
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import type { CallerIdentity, Context } from "../main/lib/trpc"
import { DEFAULT_DEVICE_ROLE, isOwnerRole, normalizeRole, type DeviceRole } from "../shared/device-roles"
import { effectiveDeviceRole, MEMBER_ROLES, type MemberRole } from "../shared/members"

export const DEVICE_TOKEN_BYTES = 32
/** `last_seen_at` is written at most this often per device. */
export const LAST_SEEN_WRITE_INTERVAL_MS = 60_000

export interface DeviceRecord {
  id: string
  label: string
  platform: string
  createdAt: number
  lastSeenAt: number | null
  revokedAt: number | null
  /**
   * From `get`/`list`: the device's own restriction (migration 0057; devices paired before roles are unrestricted
   * «owner» ones). From `authenticate`: the right the transport enforces, the same as `roleOf`: the smaller of the
   * member's role and that restriction.
   */
  role: DeviceRole
  /** The person this device belongs to (migration 0071); null only before the migration reached the row. */
  memberId?: string | null
}

/** The member behind a device call, as `requireIdentity` hands it to the visibility rules. */
export interface DeviceMember {
  id: string
  role: MemberRole
}

interface DeviceRow {
  id: string
  label: string
  platform: string
  token_hash: string
  created_at: number
  last_seen_at: number | null
  revoked_at: number | null
  role: string
  permissions: string | null
  member_id?: string | null
}

/** A device row joined with its member (`roleOf` reads this). */
interface DeviceMemberRow extends DeviceRow {
  m_role: string | null
  m_status: string | null
  m_terminal: number | null
}

/** One entry of the access audit list (`device_audit_log`). */
export interface DeviceAuditEntry {
  id: string
  at: number
  /** The device that made the change; null for the server itself. */
  actorDeviceId: string | null
  action: DeviceAuditAction
  targetKind: "device" | "agent-token" | "locked-assistant-token" | "member"
  targetId: string
  detail: Record<string, unknown> | null
}

export type DeviceAuditAction =
  | "role-changed" | "renamed" | "disconnected" | "revoked" | "paired" | "pairing-issued" | "token-created"
  // The team (migration 0071): `targetKind: "member"`, `targetId` the member.
  | "member-updated" | "member-disabled" | "member-enabled" | "member-joined" | "invite-created" | "invite-revoked"

/** Why a role change or revocation was refused. */
export class DeviceAccessError extends Error {
  constructor(readonly code: "unknown-device" | "revoked" | "last-owner") {
    super(code)
    this.name = "DeviceAccessError"
  }
}

/** Marker for devices of a disabled member: `resolved` answers null for them, like for a revoked device. */
const CLOSED_ROLE: DeviceRole = { preset: "viewer" }

export function generateDeviceToken(): string {
  return randomBytes(DEVICE_TOKEN_BYTES).toString("base64url")
}

/** Hex sha256 of a token; the only form that is ever persisted. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

/** Constant-time equality of two hex digests. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex")
  const right = Buffer.from(b, "hex")
  if (left.length !== right.length || left.length === 0) return false
  return timingSafeEqual(left, right)
}

/** `Authorization: Bearer <token>` → token, or null when absent/malformed. */
export function parseBearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== "string") return null
  const match = /^Bearer\s+([A-Za-z0-9_-]+)\s*$/i.exec(header)
  return match ? match[1]! : null
}

export interface DeviceRegistryOptions {
  sqlite: Database.Database
  /** Injectable clock (epoch ms). */
  now?: () => number
}

function parsePermissions(value: string | null): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function toRecord(row: DeviceRow): DeviceRecord {
  return {
    id: row.id,
    label: row.label,
    platform: row.platform,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
    role: normalizeRole(row.role, parsePermissions(row.permissions)),
    memberId: row.member_id ?? null,
  }
}

const isMemberRole = (value: unknown): value is MemberRole => typeof value === "string" && (MEMBER_ROLES as readonly string[]).includes(value)

function serializeRole(role: DeviceRole): { role: string; permissions: string | null } {
  const normalized = normalizeRole(role.preset, role.permissions)
  return {
    role: normalized.preset,
    permissions: normalized.preset === "custom" ? JSON.stringify(normalized.permissions) : null,
  }
}

/**
 * The `api_devices` table plus the in-process revocation signal the transport
 * uses to drop live connections.
 */
export class DeviceRegistry {
  private readonly sqlite: Database.Database
  private readonly now: () => number
  private readonly revokedListeners = new Set<(deviceId: string) => void>()
  private readonly accessListeners = new Set<(deviceId: string) => void>()
  private readonly lastSeenWrites = new Map<string, number>()
  /** Server-side narrowing applied to an active device's effective role (the web module closes a browser's terminal). */
  private readonly roleGuards: Array<(device: { id: string; platform: string }, role: DeviceRole) => DeviceRole> = []
  /** Active devices' effective roles and members, read on every call; dropped on any change. */
  private roleCache: Map<string, { role: DeviceRole; member: DeviceMember | null }> | null = null

  constructor(options: DeviceRegistryOptions) {
    this.sqlite = options.sqlite
    this.now = options.now ?? Date.now
  }

  /** Create a device and return its token exactly once. */
  create(input: { label: string; platform: string; role?: DeviceRole; memberId?: string | null }): { device: DeviceRecord; token: string } {
    const token = generateDeviceToken()
    const now = this.now()
    const row: DeviceRow = {
      id: randomUUID(),
      label: input.label,
      platform: input.platform,
      token_hash: hashToken(token),
      created_at: now,
      last_seen_at: null,
      revoked_at: null,
      ...serializeRole(input.role ?? DEFAULT_DEVICE_ROLE),
      // A device nobody vouches for belongs to the owner (the owner pairs it from their own device or the server shell).
      member_id: input.memberId ?? this.ownerMemberId(),
    }
    this.sqlite
      .prepare(
        "INSERT INTO api_devices (id, label, platform, token_hash, created_at, last_seen_at, revoked_at, role, permissions, member_id) " +
          "VALUES (@id, @label, @platform, @token_hash, @created_at, @last_seen_at, @revoked_at, @role, @permissions, @member_id)",
      )
      .run(row)
    this.roleCache = null
    return { device: toRecord(row), token }
  }

  /**
   * Resolve a presented token to its (non-revoked) device, comparing every
   * stored digest in constant time. Null for unknown or revoked tokens.
   */
  authenticate(token: string): DeviceRecord | null {
    if (typeof token !== "string" || token.length === 0 || token.length > 512) return null
    const presented = hashToken(token)
    const rows = this.sqlite
      .prepare("SELECT * FROM api_devices ORDER BY created_at")
      .all() as DeviceRow[]
    let match: DeviceRow | null = null
    for (const row of rows) {
      // Compare every row so timing does not depend on where the match sits.
      if (digestsEqual(row.token_hash, presented) && match === null) match = row
    }
    if (!match || match.revoked_at !== null) return null
    if (this.memberDisabled(match.member_id ?? null)) return null
    this.touch(match.id)
    // The transport judges every non-tRPC path (voice, assets, files, vault objects, executor, preview) by this role,
    // so it is the enforced one: the member's role narrowed by the device's own restriction, not the restriction alone.
    const record = toRecord(match)
    const effective = this.resolved(match.id)?.role
    return effective ? { ...record, role: effective } : record
  }

  private memberDisabled(memberId: string | null): boolean {
    if (!memberId) return false
    try {
      const row = this.sqlite.prepare("SELECT status FROM members WHERE id = ?").get(memberId) as { status: string } | undefined
      return row?.status === "disabled"
    } catch {
      return false
    }
  }

  /** The first active owner member, or null on a database the members migration has not reached. */
  ownerMemberId(): string | null {
    try {
      const row = this.sqlite.prepare("SELECT id FROM members WHERE role = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1").get() as { id: string } | undefined
      return row?.id ?? null
    } catch {
      return null
    }
  }

  private touch(deviceId: string): void {
    const now = this.now()
    const last = this.lastSeenWrites.get(deviceId)
    if (last !== undefined && now - last < LAST_SEEN_WRITE_INTERVAL_MS) return
    this.lastSeenWrites.set(deviceId, now)
    this.sqlite
      .prepare("UPDATE api_devices SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now, deviceId)
  }

  get(deviceId: string): DeviceRecord | null {
    const row = this.sqlite.prepare("SELECT * FROM api_devices WHERE id = ?").get(deviceId) as
      | DeviceRow
      | undefined
    return row ? toRecord(row) : null
  }

  list(): DeviceRecord[] {
    const rows = this.sqlite
      .prepare("SELECT * FROM api_devices ORDER BY created_at")
      .all() as DeviceRow[]
    return rows.map(toRecord)
  }

  /** Devices whose token is currently accepted. */
  countActive(): number {
    const row = this.sqlite
      .prepare("SELECT COUNT(*) AS count FROM api_devices WHERE revoked_at IS NULL")
      .get() as { count: number }
    return row.count
  }

  /**
   * The role of an active device, or null when it is unknown or revoked (the
   * caller then refuses the call). Read on every procedure call, so a role
   * change applies to the next call on every connection.
   */
  roleOf(deviceId: string): DeviceRole | null {
    return this.resolved(deviceId)?.role ?? null
  }

  /** The member behind an active device (null: unknown, revoked, or an owner-less database). */
  memberOf(deviceId: string): DeviceMember | null {
    return this.resolved(deviceId)?.member ?? null
  }

  /** Forget cached roles: the member store calls this after any change to a member (role, terminal, status). */
  invalidateRoles(): void {
    this.roleCache = null
  }

  /**
   * Narrow the effective role of some devices (never widens: a guard returns the role it was given, plus `denyAreas`).
   * Applied after the member and the device restriction, on every read.
   */
  addRoleGuard(guard: (device: { id: string; platform: string }, role: DeviceRole) => DeviceRole): void {
    this.roleGuards.push(guard)
    this.roleCache = null
  }

  /** A device's access changed outside `setRole` (a guard's input moved): re-read roles and close its sockets so they restart under the new role. */
  notifyAccessChanged(deviceId: string): void {
    this.roleCache = null
    this.emitAccessChanged(deviceId)
  }

  private resolved(deviceId: string): { role: DeviceRole; member: DeviceMember | null } | null {
    if (!this.roleCache) {
      let rows: DeviceMemberRow[]
      try {
        rows = this.sqlite
          .prepare(
            "SELECT d.*, m.role AS m_role, m.status AS m_status, m.terminal_enabled AS m_terminal " +
              "FROM api_devices d LEFT JOIN members m ON m.id = d.member_id WHERE d.revoked_at IS NULL",
          )
          .all() as DeviceMemberRow[]
      } catch {
        // A database the members migration has not reached (a bare test handle): devices keep their own roles.
        rows = (this.sqlite.prepare("SELECT * FROM api_devices WHERE revoked_at IS NULL").all() as DeviceRow[]).map((row) => ({ ...row, m_role: null, m_status: null, m_terminal: null }))
      }
      const guarded = (row: DeviceRow, role: DeviceRole): DeviceRole =>
        this.roleGuards.reduce((current, guard) => guard({ id: row.id, platform: row.platform }, current), role)
      this.roleCache = new Map<string, { role: DeviceRole; member: DeviceMember | null }>(
        rows.map((row): [string, { role: DeviceRole; member: DeviceMember | null }] => {
          const restriction = toRecord(row).role
          if (!row.member_id || !isMemberRole(row.m_role)) return [row.id, { role: guarded(row, restriction), member: null }]
          const member: DeviceMember = { id: row.member_id, role: row.m_role }
          // A disabled member's devices are closed at once: no role, as for a revoked device.
          if (row.m_status === "disabled") return [row.id, { role: CLOSED_ROLE, member }]
          return [row.id, { role: guarded(row, effectiveDeviceRole({ id: row.member_id, role: row.m_role, terminalEnabled: row.m_terminal === 1 }, restriction)), member }]
        }),
      )
    }
    const entry = this.roleCache.get(deviceId)
    return entry && entry.role !== CLOSED_ROLE ? entry : null
  }

  /** Active owner devices. */
  countActiveOwners(): number {
    const row = this.sqlite
      .prepare("SELECT COUNT(*) AS count FROM api_devices WHERE revoked_at IS NULL AND role = 'owner'")
      .get() as { count: number }
    return row.count
  }

  /**
   * Change a device's role. Refuses to leave the server without an active
   * owner. Records the change and tells listeners (the transport closes the
   * device's live connections so subscriptions restart under the new role).
   */
  setRole(deviceId: string, role: DeviceRole, actorDeviceId: string | null): DeviceRecord {
    const next = normalizeRole(role.preset, role.permissions)
    const updated = this.sqlite.transaction(() => {
      const existing = this.get(deviceId)
      if (!existing) throw new DeviceAccessError("unknown-device")
      if (existing.revokedAt !== null) throw new DeviceAccessError("revoked")
      if (isOwnerRole(existing.role) && !isOwnerRole(next) && this.countActiveOwners() <= 1) {
        throw new DeviceAccessError("last-owner")
      }
      const stored = serializeRole(next)
      this.sqlite
        .prepare("UPDATE api_devices SET role = ?, permissions = ? WHERE id = ?")
        .run(stored.role, stored.permissions, deviceId)
      this.recordAudit({
        actorDeviceId,
        action: "role-changed",
        targetKind: "device",
        targetId: deviceId,
        detail: { from: existing.role, to: next },
      })
      return { ...existing, role: next }
    })()
    this.roleCache = null
    this.emitAccessChanged(deviceId)
    return updated
  }

  /** Rename a device (the label shown in the device list). */
  rename(deviceId: string, label: string, actorDeviceId: string | null): DeviceRecord {
    const existing = this.get(deviceId)
    if (!existing) throw new DeviceAccessError("unknown-device")
    if (existing.revokedAt !== null) throw new DeviceAccessError("revoked")
    this.sqlite.prepare("UPDATE api_devices SET label = ? WHERE id = ?").run(label, deviceId)
    this.recordAudit({ actorDeviceId, action: "renamed", targetKind: "device", targetId: deviceId, detail: { from: existing.label, to: label } })
    return { ...existing, label }
  }

  /**
   * Revoke with the owner guard: the last active owner cannot be revoked.
   * Records the revocation. Returns false when it was already revoked.
   */
  revokeGuarded(deviceId: string, actorDeviceId: string | null): boolean {
    const existing = this.get(deviceId)
    if (!existing) throw new DeviceAccessError("unknown-device")
    if (existing.revokedAt !== null) return false
    if (isOwnerRole(existing.role) && this.countActiveOwners() <= 1) throw new DeviceAccessError("last-owner")
    const revoked = this.revoke(deviceId)
    if (revoked) {
      this.recordAudit({ actorDeviceId, action: "revoked", targetKind: "device", targetId: deviceId, detail: { label: existing.label } })
    }
    return revoked
  }

  /** Append to the access audit list. */
  recordAudit(entry: Omit<DeviceAuditEntry, "id" | "at">): DeviceAuditEntry {
    const full: DeviceAuditEntry = { id: randomUUID(), at: this.now(), ...entry }
    this.sqlite
      .prepare(
        "INSERT INTO device_audit_log (id, at, actor_device_id, action, target_kind, target_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(full.id, full.at, full.actorDeviceId, full.action, full.targetKind, full.targetId, full.detail ? JSON.stringify(full.detail) : null)
    return full
  }

  /** The newest audit entries first. */
  listAudit(limit = 100): DeviceAuditEntry[] {
    const rows = this.sqlite
      .prepare("SELECT * FROM device_audit_log ORDER BY at DESC, rowid DESC LIMIT ?")
      .all(Math.max(1, Math.min(500, Math.floor(limit)))) as Array<{
      id: string
      at: number
      actor_device_id: string | null
      action: DeviceAuditAction
      target_kind: DeviceAuditEntry["targetKind"]
      target_id: string
      detail: string | null
    }>
    return rows.map((row) => ({
      id: row.id,
      at: row.at,
      actorDeviceId: row.actor_device_id,
      action: row.action,
      targetKind: row.target_kind,
      targetId: row.target_id,
      detail: (parsePermissions(row.detail) as Record<string, unknown> | undefined) ?? null,
    }))
  }

  /** Called after a device's role changed (the transport drops its live connections). */
  onAccessChanged(listener: (deviceId: string) => void): () => void {
    this.accessListeners.add(listener)
    return () => {
      this.accessListeners.delete(listener)
    }
  }

  private emitAccessChanged(deviceId: string): void {
    for (const listener of [...this.accessListeners]) {
      try {
        listener(deviceId)
      } catch (error) {
        console.error("[server] Device access listener failed:", error)
      }
    }
  }

  /** Mark a device revoked; false when unknown or already revoked. */
  revoke(deviceId: string): boolean {
    const result = this.sqlite
      .prepare("UPDATE api_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(this.now(), deviceId)
    if (result.changes === 0) return false
    this.roleCache = null
    this.lastSeenWrites.delete(deviceId)
    for (const listener of [...this.revokedListeners]) {
      try {
        listener(deviceId)
      } catch (error) {
        console.error("[server] Device revocation listener failed:", error)
      }
    }
    return true
  }

  onRevoked(listener: (deviceId: string) => void): () => void {
    this.revokedListeners.add(listener)
    return () => {
      this.revokedListeners.delete(listener)
    }
  }
}

export function unauthorized(message = "A valid device token is required"): TRPCError {
  return new TRPCError({ code: "UNAUTHORIZED", message })
}

/**
 * Turn a presented token into the device identity every procedure sees, or
 * throw UNAUTHORIZED so the adapter answers before any procedure body runs.
 */
export function resolveDeviceIdentity(registry: DeviceRegistry, token: string | null): CallerIdentity {
  if (!token) throw unauthorized()
  const device = registry.authenticate(token)
  if (!device) throw unauthorized()
  return { kind: "device", deviceId: device.id }
}

/** The subset of `AgentTokenRegistry` the transport needs (kept structural to avoid an import cycle). */
export interface AgentTokenAuthenticator {
  authenticate(token: string): { id: string; scopes: readonly string[]; projectId?: string | null } | null
}

/** The subset of `LockedAssistantTokenRegistry` the transport needs. */
export interface LockedAssistantTokenAuthenticator {
  authenticate(token: string): { id: string; deviceId: string; subChatId: string; scopes: readonly string[] } | null
}

/**
 * Device or agent identity of a presented token. `gat_`-prefixed tokens are
 * only ever looked up in the agent registry and `gla_` ones in the
 * locked-assistant registry (each refused when its registry is not
 * configured); everything else is a device token.
 */
export function resolveCallerIdentity(
  registry: DeviceRegistry,
  agentTokens: AgentTokenAuthenticator | undefined,
  token: string | null,
  lockedAssistantTokens?: LockedAssistantTokenAuthenticator,
): CallerIdentity {
  if (token && token.startsWith("gla_")) {
    const locked = lockedAssistantTokens?.authenticate(token) ?? null
    if (!locked) throw unauthorized("A valid locked-assistant token is required")
    return { kind: "agent", tokenId: locked.id, scopes: [...locked.scopes], deviceId: locked.deviceId, lockedSubChatId: locked.subChatId }
  }
  if (token && token.startsWith("gat_")) {
    const agent = agentTokens?.authenticate(token) ?? null
    // A model API key is for `/v1/*` only (`./model-api-http.ts`): not even the procedures open to every agent token.
    if (!agent || agent.scopes.every((scope) => scope === "models:use")) throw unauthorized("A valid agent token is required")
    return { kind: "agent", tokenId: agent.id, scopes: [...agent.scopes], ...(agent.projectId ? { projectId: agent.projectId } : {}) }
  }
  return resolveDeviceIdentity(registry, token)
}

/**
 * The tRPC context of a device call: no window on a headless server. With a
 * registry, a device identity carries its role resolver, so `requireIdentity`
 * reads the current role on every call (a role change or revocation applies
 * to long-lived WebSocket connections at their next call).
 */
export function createDeviceContext(identity: CallerIdentity, registry?: Pick<DeviceRegistry, "roleOf"> & Partial<Pick<DeviceRegistry, "memberOf">>): Context {
  if (identity.kind === "device" && registry) {
    const deviceId = identity.deviceId
    return { identity, getWindow: () => null, deviceRole: () => registry.roleOf(deviceId), deviceMember: () => registry.memberOf?.(deviceId) ?? null }
  }
  // A phone's lock-screen token never reaches beyond its device's role.
  if (identity.kind === "agent" && identity.deviceId && registry) {
    const deviceId = identity.deviceId
    return { identity, getWindow: () => null, deviceRole: () => registry.roleOf(deviceId), deviceMember: () => registry.memberOf?.(deviceId) ?? null }
  }
  return { identity, getWindow: () => null }
}
