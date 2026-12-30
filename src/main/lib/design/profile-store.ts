/**
 * The design layer's profile half, in the key/value store (no tables, like the structure plan): the owner's approvals
 * (stage + content hash + time) and the screens agents have claimed. The design itself is files (store.ts).
 * Every function takes the kv handle as the last parameter so tests can pass an in-memory one.
 */
import { z } from "zod"
import { getJson, setJson, type KvSqlite } from "../db/kv"
import {
  approvalsSchema, claimActive, claimSchema, DESIGN_LIMITS, type ApprovalStage, type DesignApprovals, type DesignClaim,
} from "../../../shared/design"
import { designScanSchema, emptyDesignScan, parseDesignScan, type DesignScan } from "../../../shared/design-scan"

export const designKeys = {
  approvals: (projectId: string) => `design.approvals.v1:${projectId}`,
  claims: (projectId: string) => `design.claims.v1:${projectId}`,
  /** Screenshots attached to screen states: written by `attach_shot`, read by the shots.coverage check and the pipeline (see shots.ts). */
  shots: (projectId: string) => `design.shots.v1:${projectId}`,
  /** The scan of the project's main copy; a working copy on its own branch keeps its own (`...:<branch>`). */
  scan: (projectId: string, branch?: string | null) => (branch ? `design.scan.v1:${projectId}:${branch.slice(0, 120)}` : `design.scan.v1:${projectId}`),
}

// ---- approvals: written only by the owner's procedure (trpc/routers/design.ts), never by the agent tool ----
export function loadApprovals(projectId: string, sqlite?: KvSqlite): DesignApprovals {
  try {
    const parsed = approvalsSchema.safeParse(getJson<unknown>(designKeys.approvals(projectId), sqlite) ?? {})
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

/** `files` (ux stage): the hash of each file as approved, so a later edit of one screen is known by name (see approvalSchema). */
export function saveApproval(projectId: string, stage: ApprovalStage, hash: string, now: number, sqlite?: KvSqlite, files?: Record<string, string>): DesignApprovals {
  const next: DesignApprovals = { ...loadApprovals(projectId, sqlite), [stage]: { stage, hash, at: now, ...(files && Object.keys(files).length ? { files } : {}) } }
  setJson(designKeys.approvals(projectId), next, sqlite)
  return next
}

export function clearApproval(projectId: string, stage: ApprovalStage, sqlite?: KvSqlite): DesignApprovals {
  const next: DesignApprovals = { ...loadApprovals(projectId, sqlite) }
  delete next[stage]
  setJson(designKeys.approvals(projectId), next, sqlite)
  return next
}

// ---- code scan: written by `refresh` / `extract` (design/scan/service.ts), read by design.scan; derived data, recomputed ----
/** `branch` empty = the project's main copy. */
export function loadScan(projectId: string, sqlite?: KvSqlite, branch?: string | null): DesignScan {
  try {
    return parseDesignScan(getJson<unknown>(designKeys.scan(projectId, branch), sqlite)) ?? emptyDesignScan()
  } catch {
    return emptyDesignScan()
  }
}

/** Throws on a value that breaks the contract, so a bad scan never replaces a good one. */
export function saveScan(projectId: string, scan: DesignScan, sqlite?: KvSqlite, branch?: string | null): DesignScan {
  const valid = designScanSchema.parse(scan)
  setJson(designKeys.scan(projectId, branch), valid, sqlite)
  return valid
}

// ---- claims ----
const claimsStateSchema = z.object({ claims: z.array(claimSchema).max(DESIGN_LIMITS.screens) }).strict()

/** The claims that still hold (an expired one does not count). Throws when the store cannot be read. */
function readClaims(projectId: string, now: number, sqlite?: KvSqlite): DesignClaim[] {
  const parsed = claimsStateSchema.safeParse(getJson<unknown>(designKeys.claims(projectId), sqlite) ?? { claims: [] })
  return parsed.success ? parsed.data.claims.filter((c) => claimActive(c, now)) : []
}

/** `readClaims` for showing them: none when they cannot be read. Never to decide whether another agent's work may be written. */
export function loadClaims(projectId: string, now: number, sqlite?: KvSqlite): DesignClaim[] {
  try {
    return readClaims(projectId, now, sqlite)
  } catch {
    return []
  }
}

const saveClaims = (projectId: string, claims: DesignClaim[], sqlite?: KvSqlite) => setJson(designKeys.claims(projectId), { claims }, sqlite)

/** The active claim on a screen, if any. */
export const claimOn = (projectId: string, key: string, now: number, sqlite?: KvSqlite): DesignClaim | undefined =>
  loadClaims(projectId, now, sqlite).find((c) => c.key === key)

/** `claimOn` before a write: throws when the claims cannot be read, since "no claim" would let another agent's work be written. */
export const claimToWrite = (projectId: string, key: string, now: number, sqlite?: KvSqlite): DesignClaim | undefined =>
  readClaims(projectId, now, sqlite).find((c) => c.key === key)

export interface ClaimResult { claimed: DesignClaim[]; rejected: { key: string; heldBy: string; until: number }[] }

/**
 * Claim screens for `by` (a chat id); a screen held by someone else is refused, one's own claim is renewed. When the claims
 * cannot be read nothing is claimed or refused: saving over them would drop the claims of the others.
 */
export function claimScreens(projectId: string, by: string, keys: readonly string[], note: string | undefined, now: number, sqlite?: KvSqlite): ClaimResult {
  const result: ClaimResult = { claimed: [], rejected: [] }
  let current: DesignClaim[]
  try {
    current = readClaims(projectId, now, sqlite)
  } catch {
    return result
  }
  const next = [...current]
  for (const key of keys) {
    const held = next.find((c) => c.key === key)
    if (held && held.by !== by) { result.rejected.push({ key, heldBy: held.by, until: held.expiresAt }); continue }
    const claim: DesignClaim = { key, by, ...(note ? { note } : {}), since: held?.since ?? now, expiresAt: now + DESIGN_LIMITS.claimTtlMs }
    if (held) next.splice(next.indexOf(held), 1, claim)
    else next.push(claim)
    result.claimed.push(claim)
  }
  saveClaims(projectId, next, sqlite)
  return result
}

/** Release `by`'s claims: the named screens, or all of theirs. Returns the keys released. */
export function releaseScreens(projectId: string, by: string, keys: readonly string[] | "all", now: number, sqlite?: KvSqlite): string[] {
  const current = loadClaims(projectId, now, sqlite)
  const released = current.filter((c) => c.by === by && (keys === "all" || keys.includes(c.key))).map((c) => c.key)
  if (released.length > 0) saveClaims(projectId, current.filter((c) => !released.includes(c.key)), sqlite)
  return released
}

/** Drop every claim on a screen that was removed. */
export function dropClaims(projectId: string, keys: readonly string[], now: number, sqlite?: KvSqlite): void {
  const current = loadClaims(projectId, now, sqlite)
  if (current.some((c) => keys.includes(c.key))) saveClaims(projectId, current.filter((c) => !keys.includes(c.key)), sqlite)
}

// Screenshots attached to screen states live under `designKeys.shots`; reading and writing them is shots.ts (attach_shot).
