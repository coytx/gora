/**
 * Members and invitations of the server (design «команда», stage 3 foundation; tables from migration 0071).
 *
 * `MemberStore` is the one writer of `members` and `invites`. It works on the raw better-sqlite3 handle like
 * `DeviceRegistry` (src/server/auth.ts), so the transport, the tRPC router and tests share it. Invite codes are
 * 256 random bits; only `sha256(code)` is stored and the code is shown once. Joining exchanges the invite for the
 * ordinary short pairing code (`PairCodeIssuer`), so the phone/desktop enrolment helper stays what it is.
 */
import type Database from "better-sqlite3"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import {
  DEFAULT_INVITE_TTL_DAYS,
  DEFAULT_MEMBER_DEVICE_LIMIT,
  INVITE_CODE_BYTES,
  INVITE_TTL_DAYS,
  licenseCount,
  MEMBER_ROLES,
  type LicenseCount,
  type MemberKind,
  type MemberRole,
  type MemberStatus,
} from "../shared/members"
import { get as kvGet, set as kvSet } from "../main/lib/db/kv"

export interface MemberRecord {
  id: string
  name: string
  role: MemberRole
  status: MemberStatus
  kind: MemberKind
  avatar: string | null
  terminalEnabled: boolean
  nameSource: string
  tourDoneAt: number | null
  createdAt: number
  createdBy: string | null
  disabledAt: number | null
}

export interface MemberView extends MemberRecord {
  /** Active devices and a platform summary for the list. */
  devices: Array<{ id: string; label: string; platform: string; lastSeenAt: number | null; restriction: string }>
  telegram: Array<{ userId: string; displayName: string; username: string | null }>
  lastSeenAt: number | null
}

export type InviteStatus = "pending" | "exchanged" | "used" | "revoked"

export interface InviteRecord {
  id: string
  memberId: string
  expiresAt: number
  deviceLimit: number
  createdBy: string | null
  status: InviteStatus
  createdAt: number
  usedAt: number | null
}

export type MemberErrorCode =
  | "unknown-member"
  | "last-owner"
  | "owner-protected"
  | "invalid-name"
  | "invalid-role"
  | "invite-invalid"
  | "invite-limit"
  | "locked"
  | "unknown-project"

export class MemberError extends Error {
  constructor(readonly code: MemberErrorCode, message?: string) {
    super(message ?? code)
    this.name = "MemberError"
  }
}

interface MemberRow {
  id: string
  name: string
  role: string
  status: string
  kind: string
  avatar: string | null
  terminal_enabled: number
  name_source: string
  tour_done_at: number | null
  created_at: number
  created_by: string | null
  disabled_at: number | null
}

interface InviteRow {
  id: string
  code_hash: string
  member_id: string
  expires_at: number
  device_limit: number
  created_by: string | null
  status: string
  created_at: number
  used_at: number | null
}

const toMember = (row: MemberRow): MemberRecord => ({
  id: row.id,
  name: row.name,
  role: (MEMBER_ROLES as readonly string[]).includes(row.role) ? (row.role as MemberRole) : "observer",
  status: row.status as MemberStatus,
  kind: row.kind === "guest" ? "guest" : "staff",
  avatar: row.avatar,
  terminalEnabled: row.terminal_enabled === 1,
  nameSource: row.name_source,
  tourDoneAt: row.tour_done_at,
  createdAt: row.created_at,
  createdBy: row.created_by,
  disabledAt: row.disabled_at,
})

const toInvite = (row: InviteRow): InviteRecord => ({
  id: row.id,
  memberId: row.member_id,
  expiresAt: row.expires_at,
  deviceLimit: row.device_limit,
  createdBy: row.created_by,
  status: row.status as InviteStatus,
  createdAt: row.created_at,
  usedAt: row.used_at,
})

/** Hex sha256 of an invite code: the only form that is ever stored. */
export const hashInviteCode = (code: string): string => createHash("sha256").update(code, "utf8").digest("hex")

export const INVITE_EXCHANGE_MAX_FAILURES = 10
export const INVITE_EXCHANGE_WINDOW_MS = 5 * 60_000

export const TELEGRAM_BANNER_DISMISSED_KEY = "team.telegramBannerDismissed"
const cleanName = (value: unknown): string | null => {
  if (typeof value !== "string") return null
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim()
  return text.length >= 1 && text.length <= 60 ? text : null
}

/** What `disable` does around the database; the server wires real implementations, tests pass spies. */
export interface MemberSideEffects {
  /** Revoke a device (closes its sessions and tokens): `DeviceRegistry.revoke`. */
  revokeDevice?: (deviceId: string) => void
  /** Drop the roles cache after any member change: `DeviceRegistry.invalidateRoles`. */
  invalidateRoles?: () => void
  /** Remove the SSH keys the enrolment helper labelled with this member / these devices. */
  removeKeys?: (memberId: string, deviceIds: readonly string[]) => void
  /** Stop the tasks this member started; returns how many. */
  stopTasks?: (memberId: string) => number
  /** Move or pause the scheduled tasks this member created; returns how many. */
  handoverScheduled?: (memberId: string, mode: "owner" | "pause", ownerId: string) => number
  /** Append to the access audit list. */
  audit?: (action: string, memberId: string, detail: Record<string, unknown> | null, actorMemberId: string | null) => void
}

export interface MemberStoreOptions {
  sqlite: Database.Database
  now?: () => number
  effects?: MemberSideEffects
}

export interface DisableSummary {
  devicesRevoked: number
  telegramUnlinked: number
  invitesRevoked: number
  tasksStopped: number
  scheduledMoved: number
  handover: "owner" | "pause"
}

export class MemberStore {
  private readonly sqlite: Database.Database
  private readonly now: () => number
  private readonly effects: MemberSideEffects
  private readonly exchangeFailures = new Map<string, { windowStart: number; count: number }>()

  constructor(options: MemberStoreOptions) {
    this.sqlite = options.sqlite
    this.now = options.now ?? Date.now
    this.effects = options.effects ?? {}
  }

  // -- members ---------------------------------------------------------------------------------

  get(id: string): MemberRecord | null {
    const row = this.sqlite.prepare("SELECT * FROM members WHERE id = ?").get(id) as MemberRow | undefined
    return row ? toMember(row) : null
  }

  owner(): MemberRecord | null {
    const row = this.sqlite.prepare("SELECT * FROM members WHERE role = 'owner' AND status = 'active' ORDER BY created_at LIMIT 1").get() as MemberRow | undefined
    return row ? toMember(row) : null
  }

  list(): MemberView[] {
    const rows = this.sqlite.prepare("SELECT * FROM members ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, created_at").all() as MemberRow[]
    const devices = this.sqlite.prepare("SELECT id, label, platform, last_seen_at, role, member_id FROM api_devices WHERE revoked_at IS NULL AND member_id IS NOT NULL").all() as Array<{ id: string; label: string; platform: string; last_seen_at: number | null; role: string; member_id: string }>
    const telegram = this.sqlite.prepare("SELECT user_id, display_name, username, member_id FROM telegram_users WHERE revoked_at IS NULL AND member_id IS NOT NULL").all() as Array<{ user_id: string; display_name: string; username: string | null; member_id: string }>
    return rows.map((row) => {
      const own = devices.filter((device) => device.member_id === row.id)
      return {
        ...toMember(row),
        devices: own.map((device) => ({ id: device.id, label: device.label, platform: device.platform, lastSeenAt: device.last_seen_at, restriction: device.role })),
        telegram: telegram.filter((entry) => entry.member_id === row.id).map((entry) => ({ userId: entry.user_id, displayName: entry.display_name, username: entry.username })),
        lastSeenAt: own.reduce<number | null>((latest, device) => (device.last_seen_at !== null && (latest === null || device.last_seen_at > latest) ? device.last_seen_at : latest), null),
      }
    })
  }

  license(): LicenseCount {
    return licenseCount(this.list())
  }

  /** A person who will join through an invite: status `invited` until their first device pairs. */
  createInvited(input: { name: string; role: MemberRole; terminalEnabled?: boolean; createdBy: string | null }): MemberRecord {
    const name = cleanName(input.name)
    if (!name) throw new MemberError("invalid-name")
    if (input.role !== "member" && input.role !== "observer") throw new MemberError("invalid-role")
    const id = randomUUID()
    this.sqlite
      .prepare("INSERT INTO members (id, name, role, status, kind, terminal_enabled, name_source, created_at, created_by) VALUES (?, ?, ?, 'invited', 'staff', ?, 'invite', ?, ?)")
      .run(id, name, input.role, input.terminalEnabled ? 1 : 0, this.now(), input.createdBy)
    this.changed()
    return this.get(id)!
  }

  update(id: string, patch: { name?: string; role?: MemberRole; terminalEnabled?: boolean }, actorMemberId: string | null): MemberRecord {
    const existing = this.get(id)
    if (!existing) throw new MemberError("unknown-member")
    const name = patch.name === undefined ? existing.name : cleanName(patch.name)
    if (!name) throw new MemberError("invalid-name")
    const role = patch.role ?? existing.role
    if (!(MEMBER_ROLES as readonly string[]).includes(role)) throw new MemberError("invalid-role")
    // Owners are made on the server shell, not from the page; the last owner is never demoted.
    if (patch.role !== undefined && patch.role !== existing.role) {
      if (existing.role === "owner") {
        if (this.countOwners() <= 1) throw new MemberError("last-owner")
      } else if (patch.role === "owner") {
        throw new MemberError("owner-protected", "A member becomes an owner only on the server")
      }
    }
    this.sqlite
      .prepare("UPDATE members SET name = ?, role = ?, terminal_enabled = ?, name_source = CASE WHEN ? <> name THEN 'user' ELSE name_source END WHERE id = ?")
      .run(name, role, (patch.terminalEnabled ?? existing.terminalEnabled) ? 1 : 0, name, id)
    this.effects.audit?.("member-updated", id, { from: { name: existing.name, role: existing.role, terminalEnabled: existing.terminalEnabled }, to: { name, role, terminalEnabled: patch.terminalEnabled ?? existing.terminalEnabled } }, actorMemberId)
    this.changed()
    return this.get(id)!
  }

  countOwners(): number {
    return (this.sqlite.prepare("SELECT COUNT(*) AS c FROM members WHERE role = 'owner' AND status = 'active'").get() as { c: number }).c
  }

  /**
   * Switch a person off (design §3, §5): every device is revoked and its connections closed, their Telegram is
   * unlinked and open invites are revoked. Chats and tasks stay with their name. Reversible only by a new invite.
   * The effects `removeKeys`, `stopTasks` and `handoverScheduled` are not wired by the server yet: their SSH keys stay
   * on the host, runs in progress go on and nothing is handed over.
   */
  disable(id: string, options: { handover: "owner" | "pause"; actorMemberId: string | null }): DisableSummary {
    const existing = this.get(id)
    if (!existing) throw new MemberError("unknown-member")
    if (existing.role === "owner") {
      if (this.countOwners() <= 1) throw new MemberError("last-owner")
      throw new MemberError("owner-protected", "An owner is removed on the server")
    }
    const owner = this.owner()
    const deviceIds = (this.sqlite.prepare("SELECT id FROM api_devices WHERE member_id = ? AND revoked_at IS NULL").all(id) as Array<{ id: string }>).map((row) => row.id)
    const now = this.now()
    const summary = this.sqlite.transaction((): Pick<DisableSummary, "telegramUnlinked" | "invitesRevoked"> => {
      this.sqlite.prepare("UPDATE members SET status = 'disabled', disabled_at = ? WHERE id = ?").run(now, id)
      const telegram = this.sqlite.prepare("UPDATE telegram_users SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL").run(now, id)
      const invites = this.sqlite.prepare("UPDATE invites SET status = 'revoked' WHERE member_id = ? AND status IN ('pending', 'exchanged')").run(id)
      return { telegramUnlinked: Number(telegram.changes), invitesRevoked: Number(invites.changes) }
    })()
    // Devices last, through the registry: it closes sockets and kills the device's tokens. The member row is already
    // `disabled`, so a device that slips through the registry is still refused by `roleOf`/`authenticate`.
    for (const deviceId of deviceIds) this.effects.revokeDevice?.(deviceId)
    try { this.effects.removeKeys?.(id, deviceIds) } catch (error) { console.error("[members] Could not remove SSH keys of a disabled member:", error instanceof Error ? error.message : String(error)) }
    const tasksStopped = this.effects.stopTasks?.(id) ?? 0
    const scheduledMoved = owner ? (this.effects.handoverScheduled?.(id, options.handover, owner.id) ?? 0) : 0
    const full: DisableSummary = { devicesRevoked: deviceIds.length, ...summary, tasksStopped, scheduledMoved, handover: options.handover }
    this.effects.audit?.("member-disabled", id, { ...full }, options.actorMemberId)
    this.changed()
    return full
  }

  /** A disabled person comes back as «invited»: they need a new invite; their old devices stay revoked. */
  enable(id: string, actorMemberId: string | null): MemberRecord {
    const existing = this.get(id)
    if (!existing) throw new MemberError("unknown-member")
    if (existing.status !== "disabled") return existing
    this.sqlite.prepare("UPDATE members SET status = 'invited', disabled_at = NULL WHERE id = ?").run(id)
    this.effects.audit?.("member-enabled", id, null, actorMemberId)
    this.changed()
    return this.get(id)!
  }

  /** The owner's name from profile.json replaces the migration's guess; a name somebody typed is never touched. */
  reconcileOwnerName(profileName: string | null | undefined): boolean {
    const name = cleanName(profileName)
    if (!name) return false
    const result = this.sqlite.prepare("UPDATE members SET name = ?, name_source = 'profile' WHERE role = 'owner' AND name_source = 'migration' AND name <> ?").run(name, name)
    if (Number(result.changes) > 0) this.changed()
    return Number(result.changes) > 0
  }

  /** True while the owner member has no name yet (nothing on the machine gave one): Gora asks at start-up. */
  ownerNameMissing(): boolean {
    const row = this.sqlite.prepare("SELECT 1 AS x FROM members WHERE role = 'owner' AND trim(name) = '' LIMIT 1").get()
    return row !== undefined
  }

  // -- project access ----------------------------------------------------------------------------

  setProjectAccess(projectId: string, access: "owner" | "all"): void {
    const result = this.sqlite.prepare("UPDATE projects SET access = ? WHERE id = ?").run(access, projectId)
    if (Number(result.changes) === 0) throw new MemberError("unknown-project")
    this.changed()
  }

  projectAccessList(): Array<{ id: string; name: string; access: "owner" | "all"; visibility: string }> {
    const rows = this.sqlite.prepare("SELECT id, name, access, visibility FROM projects ORDER BY name COLLATE NOCASE").all() as Array<{ id: string; name: string; access: string; visibility: string }>
    return rows.map((row) => ({ id: row.id, name: row.name, access: row.access === "all" ? "all" : "owner", visibility: row.visibility }))
  }

  // -- Telegram banner (design §9, migration step 4) -------------------------------------------------

  /** People who reach Telegram with today's access (every ordinary project) and whom the owner has not reviewed. */
  telegramBroadAccess(): { count: number; dismissed: boolean } {
    const row = this.sqlite.prepare(
      "SELECT COUNT(*) AS c FROM telegram_users t JOIN members m ON m.id = t.member_id WHERE t.revoked_at IS NULL AND m.status = 'active' AND m.role <> 'owner'",
    ).get() as { c: number }
    return { count: row.c, dismissed: kvGet(TELEGRAM_BANNER_DISMISSED_KEY, this.sqlite) === "1" }
  }

  dismissTelegramBanner(): void {
    kvSet(TELEGRAM_BANNER_DISMISSED_KEY, "1", this.sqlite)
  }

  // -- invites ---------------------------------------------------------------------------------

  /**
   * Create the person (status `invited`) and their invite. Returns the plain code once; the caller builds the link.
   * A new invite for the same person revokes their earlier open ones.
   */
  createInvite(input: { name: string; role: MemberRole; terminalEnabled?: boolean; ttlDays?: number; deviceLimit?: number; memberId?: string; createdBy: string | null }): { invite: InviteRecord; member: MemberRecord; code: string } {
    const ttlDays = (INVITE_TTL_DAYS as readonly number[]).includes(input.ttlDays ?? DEFAULT_INVITE_TTL_DAYS) ? (input.ttlDays ?? DEFAULT_INVITE_TTL_DAYS) : DEFAULT_INVITE_TTL_DAYS
    const deviceLimit = Math.max(1, Math.min(10, Math.floor(input.deviceLimit ?? DEFAULT_MEMBER_DEVICE_LIMIT)))
    const member = input.memberId
      ? this.requireInvitable(input.memberId)
      : this.createInvited({ name: input.name, role: input.role, terminalEnabled: input.terminalEnabled, createdBy: input.createdBy })
    const code = randomBytes(INVITE_CODE_BYTES).toString("base64url")
    const id = randomUUID()
    const createdAt = this.now()
    this.sqlite.transaction(() => {
      this.sqlite.prepare("UPDATE invites SET status = 'revoked' WHERE member_id = ? AND status IN ('pending', 'exchanged')").run(member.id)
      this.sqlite
        .prepare("INSERT INTO invites (id, code_hash, member_id, expires_at, device_limit, created_by, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)")
        .run(id, hashInviteCode(code), member.id, createdAt + ttlDays * 86_400_000, deviceLimit, input.createdBy, createdAt)
    })()
    return { invite: this.getInvite(id)!, member, code }
  }

  private requireInvitable(memberId: string): MemberRecord {
    const member = this.get(memberId)
    if (!member) throw new MemberError("unknown-member")
    if (member.role === "owner") throw new MemberError("owner-protected")
    if (member.status === "disabled") this.enable(memberId, null)
    return this.get(memberId)!
  }

  getInvite(id: string): InviteRecord | null {
    const row = this.sqlite.prepare("SELECT * FROM invites WHERE id = ?").get(id) as InviteRow | undefined
    return row ? toInvite(row) : null
  }

  /** Waiting invitations (not used, not revoked, not expired), newest first. Never returns codes or hashes. */
  pendingInvites(): Array<InviteRecord & { memberName: string }> {
    const rows = this.sqlite
      .prepare("SELECT i.*, m.name AS member_name FROM invites i JOIN members m ON m.id = i.member_id WHERE i.status IN ('pending', 'exchanged') AND i.expires_at > ? ORDER BY i.created_at DESC")
      .all(this.now()) as Array<InviteRow & { member_name: string }>
    return rows.map((row) => ({ ...toInvite(row), memberName: row.member_name }))
  }

  revokeInvite(id: string): boolean {
    const result = this.sqlite.prepare("UPDATE invites SET status = 'revoked' WHERE id = ? AND status IN ('pending', 'exchanged')").run(id)
    return Number(result.changes) > 0
  }

  private noteExchangeFailure(source: string): void {
    const now = this.now()
    const entry = this.exchangeFailures.get(source)
    if (!entry || now - entry.windowStart >= INVITE_EXCHANGE_WINDOW_MS) this.exchangeFailures.set(source, { windowStart: now, count: 1 })
    else entry.count += 1
    // Bounded memory: forget sources whose window is over.
    if (this.exchangeFailures.size > 2000) for (const [key, value] of this.exchangeFailures) if (now - value.windowStart >= INVITE_EXCHANGE_WINDOW_MS) this.exchangeFailures.delete(key)
  }

  /** Seconds a source must wait, 0 when it may try. Per source: one stranger cannot block anybody else's join. */
  lockedFor(source: string): number {
    const entry = this.exchangeFailures.get(source)
    if (!entry) return 0
    const left = entry.windowStart + INVITE_EXCHANGE_WINDOW_MS - this.now()
    if (left <= 0) {
      this.exchangeFailures.delete(source)
      return 0
    }
    return entry.count >= INVITE_EXCHANGE_MAX_FAILURES ? Math.ceil(left / 1000) : 0
  }

  /**
   * Validate an invite code and mark it exchanged (the caller then mints the short pairing code). Any wrong,
   * expired, used or revoked code answers the same `invite-invalid`: the answer never says which. There is no
   * global lockout (a 256-bit code cannot be guessed); failures are counted per source only.
   */
  exchange(code: unknown, source: string): { invite: InviteRecord; member: MemberRecord } {
    if (this.lockedFor(source) > 0) throw new MemberError("locked")
    const text = typeof code === "string" ? code.trim() : ""
    const row = text.length >= 43 && text.length <= 128
      ? (this.sqlite.prepare("SELECT * FROM invites WHERE code_hash = ?").get(hashInviteCode(text)) as InviteRow | undefined)
      : undefined
    const member = row ? this.get(row.member_id) : null
    if (!row || !member || row.status !== "pending" || row.expires_at <= this.now() || member.status === "disabled") {
      this.noteExchangeFailure(source)
      throw new MemberError("invite-invalid")
    }
    const used = (this.sqlite.prepare("SELECT COUNT(*) AS c FROM api_devices WHERE member_id = ? AND revoked_at IS NULL").get(member.id) as { c: number }).c
    if (used >= row.device_limit) throw new MemberError("invite-limit")
    this.sqlite.prepare("UPDATE invites SET status = 'exchanged' WHERE id = ? AND status = 'pending'").run(row.id)
    return { invite: toInvite({ ...row, status: "exchanged" }), member }
  }

  /** An exchanged invite whose device was never admitted (the owner said no, the request expired): usable again while it lasts. */
  releaseInvite(inviteId: string): boolean {
    const result = this.sqlite.prepare("UPDATE invites SET status = 'pending' WHERE id = ? AND status = 'exchanged' AND expires_at > ?").run(inviteId, this.now())
    return Number(result.changes) > 0
  }

  /** A device joined through the invite: the person is active, the invite spent. */
  completeInvite(inviteId: string, deviceId: string): { member: MemberRecord } | null {
    const invite = this.getInvite(inviteId)
    if (!invite || invite.status !== "exchanged") return null
    this.sqlite.transaction(() => {
      this.sqlite.prepare("UPDATE invites SET status = 'used', used_at = ? WHERE id = ?").run(this.now(), inviteId)
      this.sqlite.prepare("UPDATE members SET status = 'active' WHERE id = ? AND status = 'invited'").run(invite.memberId)
    })()
    this.effects.audit?.("member-joined", invite.memberId, { deviceId }, null)
    this.changed()
    const member = this.get(invite.memberId)
    return member ? { member } : null
  }

  /** Devices a member may still pair. */
  deviceRoom(memberId: string, limit: number): boolean {
    const used = (this.sqlite.prepare("SELECT COUNT(*) AS c FROM api_devices WHERE member_id = ? AND revoked_at IS NULL").get(memberId) as { c: number }).c
    return used < limit
  }

  private changed(): void {
    this.effects.invalidateRoles?.()
  }
}
