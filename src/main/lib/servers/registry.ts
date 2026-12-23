import { createHash } from "node:crypto"
import { and, asc, eq, inArray } from "drizzle-orm"
import { getDatabase, projectServers, projects, serverSecrets, servers } from "../db"
import { getRuntime } from "../../runtime"
import { serverSecretStore } from "./secrets"
import {
  SERVER_REFUSALS,
  SERVER_STATUSES,
  SERVERS_CHANGED_CHANNEL,
  type ResolveAttachedResult,
  type ServerCreateInput,
  type ServerRecord,
  type ServersChangedPayload,
  type ServerSecretKind,
  type ServerStatus,
  type ServerUpdateInput,
} from "./types"

export class ServerRegistryError extends Error {
  constructor(readonly code: "invalid" | "not-found" | "conflict", message: string) {
    super(message)
    this.name = "ServerRegistryError"
  }
}

const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const USER_RE = /^[A-Za-z_][A-Za-z0-9._-]*$/

type Row = typeof servers.$inferSelect

function publish(payload: ServersChangedPayload): void {
  try { getRuntime().events.publish(SERVERS_CHANGED_CHANNEL, payload) } catch { /* delivery never throws into callers */ }
}

function parseFingerprints(raw: string | null): string[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  } catch { return [] }
}

function toRecord(row: Row, secretKinds: Set<string>): ServerRecord {
  return {
    id: row.id,
    name: row.name,
    host: row.host,
    sshPort: row.sshPort,
    username: row.username,
    authKind: "key",
    publicKey: row.publicKey,
    keyFingerprint: row.keyFingerprint,
    hostKeys: row.hostKeys,
    hostKeyFingerprints: parseFingerprints(row.hostKeyFingerprints),
    viaServerId: row.viaServerId,
    status: (SERVER_STATUSES as readonly string[]).includes(row.status) ? (row.status as ServerStatus) : "unknown",
    statusDetail: row.statusDetail,
    lastCheckedAt: row.lastCheckedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    hasPrivateKey: secretKinds.has("ssh-private-key"),
  }
}

/** Secret presence only (kind column); ciphertext is never selected here. */
function secretKindsByServer(ids: string[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  if (!ids.length) return map
  const rows = getDatabase()
    .select({ serverId: serverSecrets.serverId, kind: serverSecrets.kind })
    .from(serverSecrets)
    .where(inArray(serverSecrets.serverId, ids))
    .all()
  for (const r of rows) {
    const set = map.get(r.serverId) ?? new Set<string>()
    set.add(r.kind)
    map.set(r.serverId, set)
  }
  return map
}

function hydrate(rows: Row[]): ServerRecord[] {
  const kinds = secretKindsByServer(rows.map(r => r.id))
  return rows.map(r => toRecord(r, kinds.get(r.id) ?? new Set()))
}

function validateFields(input: ServerUpdateInput): void {
  if (input.name !== undefined && (!input.name.trim() || input.name.trim().length > 64))
    throw new ServerRegistryError("invalid", "Server name must be 1-64 characters")
  if (input.host != null && !HOST_RE.test(input.host)) throw new ServerRegistryError("invalid", "Invalid host")
  if (input.username !== undefined && !USER_RE.test(input.username)) throw new ServerRegistryError("invalid", "Invalid username")
  if (input.sshPort !== undefined && (!Number.isInteger(input.sshPort) || input.sshPort < 1 || input.sshPort > 65535))
    throw new ServerRegistryError("invalid", "Invalid SSH port")
}

function assertViaValid(id: string | null, viaServerId: string | null | undefined): void {
  if (!viaServerId) return
  if (viaServerId === id) throw new ServerRegistryError("invalid", "A server cannot jump through itself")
  const db = getDatabase()
  let cursor: string | null = viaServerId
  const seen = new Set<string>()
  while (cursor) {
    if (cursor === id || seen.has(cursor)) throw new ServerRegistryError("invalid", "Jump host chain forms a cycle")
    seen.add(cursor)
    const next: { via: string | null } | undefined = db
      .select({ via: servers.viaServerId }).from(servers).where(eq(servers.id, cursor)).get()
    if (!next) throw new ServerRegistryError("not-found", "Jump host not found")
    cursor = next.via
  }
}

function nameTaken(name: string, exceptId?: string): boolean {
  const row = getDatabase().select({ id: servers.id }).from(servers).where(eq(servers.name, name)).get()
  return !!row && row.id !== exceptId
}

export function listServers(): ServerRecord[] {
  return hydrate(getDatabase().select().from(servers).orderBy(asc(servers.name)).all())
}

export function getServer(id: string): ServerRecord | null {
  const row = getDatabase().select().from(servers).where(eq(servers.id, id)).get()
  return row ? hydrate([row])[0]! : null
}

export function getServerByName(name: string): ServerRecord | null {
  const row = getDatabase().select().from(servers).where(eq(servers.name, name)).get()
  return row ? hydrate([row])[0]! : null
}

export function requireServer(id: string): ServerRecord {
  const s = getServer(id)
  if (!s) throw new ServerRegistryError("not-found", "Server not found")
  return s
}

export function createServer(input: ServerCreateInput): ServerRecord {
  validateFields(input)
  const name = input.name.trim()
  if (nameTaken(name)) throw new ServerRegistryError("conflict", `A server named "${name}" already exists`)
  assertViaValid(null, input.viaServerId)
  const now = Date.now()
  const row = getDatabase().insert(servers).values({
    name,
    host: input.host ?? null,
    sshPort: input.sshPort ?? 22,
    username: input.username,
    viaServerId: input.viaServerId ?? null,
    status: input.status ?? "unknown",
    createdBy: input.createdBy ?? "owner",
    createdAt: now,
    updatedAt: now,
  }).returning().get()
  publish({ serverId: row.id, reason: "created" })
  return hydrate([row])[0]!
}

export function updateServer(id: string, input: ServerUpdateInput): ServerRecord {
  requireServer(id)
  validateFields(input)
  const patch: Partial<typeof servers.$inferInsert> = { updatedAt: Date.now() }
  if (input.name !== undefined) {
    const name = input.name.trim()
    if (nameTaken(name, id)) throw new ServerRegistryError("conflict", `A server named "${name}" already exists`)
    patch.name = name
  }
  if (input.viaServerId !== undefined) { assertViaValid(id, input.viaServerId); patch.viaServerId = input.viaServerId }
  for (const k of ["host", "sshPort", "username"] as const) {
    if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k]
  }
  // Connection details changed: the old verdict no longer applies.
  if (input.host !== undefined || input.sshPort !== undefined || input.username !== undefined || input.viaServerId !== undefined) {
    patch.status = "unknown"
    patch.statusDetail = null
  }
  getDatabase().update(servers).set(patch).where(eq(servers.id, id)).run()
  publish({ serverId: id, reason: "updated" })
  return requireServer(id)
}

export function removeServer(id: string): void {
  requireServer(id)
  getDatabase().delete(servers).where(eq(servers.id, id)).run() // secrets + attachments cascade
  publish({ serverId: id, reason: "removed" })
}

export function setServerStatus(id: string, status: ServerStatus, detail: string | null = null): void {
  const now = Date.now()
  getDatabase().update(servers)
    .set({ status, statusDetail: detail, lastCheckedAt: now, updatedAt: now })
    .where(eq(servers.id, id)).run()
  publish({ serverId: id, reason: "status" })
}

/** Stores the private key through runtime.secrets and the public half on the row. The private key is not retained anywhere else. */
export function storePrivateKey(id: string, key: { privateKey: string; publicKey: string; keyFingerprint: string }): ServerRecord {
  requireServer(id)
  serverSecretStore.put(id, "ssh-private-key", key.privateKey)
  getDatabase().update(servers)
    .set({ publicKey: key.publicKey, keyFingerprint: key.keyFingerprint, updatedAt: Date.now() })
    .where(eq(servers.id, id)).run()
  publish({ serverId: id, reason: "secret" })
  return requireServer(id)
}

export function clearSecret(id: string, kind: ServerSecretKind): void {
  serverSecretStore.delete(id, kind)
  publish({ serverId: id, reason: "secret" })
}

export function pinHostKeys(id: string, lines: string[], fingerprints: string[]): ServerRecord {
  requireServer(id)
  const clean = lines.map(l => l.trim()).filter(Boolean)
  if (!clean.length) throw new ServerRegistryError("invalid", "No host keys to pin")
  getDatabase().update(servers)
    .set({ hostKeys: clean.join("\n"), hostKeyFingerprints: JSON.stringify(fingerprints), updatedAt: Date.now() })
    .where(eq(servers.id, id)).run()
  publish({ serverId: id, reason: "updated" })
  return requireServer(id)
}

/** SHA256:<base64 no padding> of an OpenSSH public key one-liner; null if unparsable. */
export function fingerprintOfPublicKey(publicKey: string): string | null {
  const blob = publicKey.trim().split(/\s+/)[1]
  if (!blob) return null
  const raw = Buffer.from(blob, "base64")
  if (!raw.length) return null
  return `SHA256:${createHash("sha256").update(raw).digest("base64").replace(/=+$/, "")}`
}

// ---------------------------------------------------------------- project attachment

export function attachServer(projectId: string, serverId: string): void {
  requireServer(serverId)
  if (!getDatabase().select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get())
    throw new ServerRegistryError("not-found", "Project not found")
  getDatabase().insert(projectServers)
    .values({ projectId, serverId, attachedAt: Date.now() })
    .onConflictDoNothing().run()
  publish({ serverId, reason: "attached", projectId })
}

export function detachServer(projectId: string, serverId: string): void {
  getDatabase().delete(projectServers)
    .where(and(eq(projectServers.projectId, projectId), eq(projectServers.serverId, serverId))).run()
  publish({ serverId, reason: "detached", projectId })
}

export function attachedServers(projectId: string): ServerRecord[] {
  const ids = getDatabase().select({ id: projectServers.serverId }).from(projectServers)
    .where(eq(projectServers.projectId, projectId)).all().map(r => r.id)
  if (!ids.length) return []
  return hydrate(getDatabase().select().from(servers).where(inArray(servers.id, ids)).orderBy(asc(servers.name)).all())
}

export function projectIdsForServer(serverId: string): string[] {
  return getDatabase().select({ id: projectServers.projectId }).from(projectServers)
    .where(eq(projectServers.serverId, serverId)).all().map(r => r.id)
}

/** Tool-side resolution with the exact refusal strings of design §3. */
export function resolveAttached(projectId: string | null, ref: string): ResolveAttachedResult {
  if (!projectId) return { error: SERVER_REFUSALS.noProject }
  const attached = attachedServers(projectId)
  const hit = attached.find(s => s.id === ref) ?? attached.find(s => s.name === ref)
  if (hit) return { server: hit }
  if (!attached.length) return { error: SERVER_REFUSALS.noneAttached }
  // Servers of other projects stay invisible: same answer as for a name that does not exist.
  return { error: SERVER_REFUSALS.unknown(ref) }
}
