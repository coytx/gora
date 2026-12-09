import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  RejectionCode,
  exportEd25519PublicKey,
  generateEd25519KeyPair,
  signRecord,
  type Delegation,
  type Grant,
} from "../../../../shared/executor-protocol"
import { LocalExecutorAuditLog, type ExecutorAuditInput, type ExecutorAuditRecord } from "../audit"
import type { ExecutorClock } from "../clock"
import { LocalDelegationVerifier, type DelegationResult } from "../delegation"
import { GrantStore } from "../grant-store"

const bytes = (value: number) => Buffer.alloc(16, value).toString("base64url")
const grantId = (value = 1) => `grt-${bytes(value)}`
const INVALID = { ok: false, code: RejectionCode.DELEGATION_INVALID }

function fixture(overrides: Partial<Grant> = {}) {
  let wall = 1_000_000
  let mono = 10_000_000_000n
  let serial = 10
  const clock: ExecutorClock = { wallNow: () => wall, monotonicNow: () => mono }
  const keys = generateEd25519KeyPair()
  const records: ExecutorAuditInput[] = []
  const audit = {
    record: async (record: ExecutorAuditInput) => {
      records.push(record)
      return {} as ExecutorAuditRecord
    },
  }
  const verifier = new LocalDelegationVerifier({ clock, serverId: "server-test", serverSigningPublicKey: keys.publicKey, audit })
  const store = new GrantStore({ clock, autoStartTimers: false })
  const grant: Grant = {
    version: 1, kind: "grant", grantId: grantId(), requestId: `req-${bytes(2)}`,
    requestHash: Buffer.alloc(32, 1).toString("base64url"),
    serverId: "server-test", profileId: "profile-test", deviceId: "device-test", ownerId: "owner-test",
    taskId: "task-test", runId: "run-test", chatId: "chat-test", lineageRoot: ["run-test", "root-agent"],
    scopes: ["files.rw", "ui.browser"], fileRoots: [{ path: "/workspace", mode: "rw" }],
    approvalId: `apr-${bytes(3)}`, approvalKind: "in-app", issuedAt: 1_000_000,
    durationMs: 600_000, deadlineAt: 1_600_000, endsWithTask: true,
    nonce: bytes(4), alg: "Ed25519", kid: "device-test", signature: Buffer.alloc(64, 1).toString("base64url"),
    ...overrides,
  }
  const approved = store.approve(grant, bytes(5))
  const make = (fields: Partial<Delegation> = {}, signer = keys.privateKey, kid = "server-test"): Delegation => {
    serial += 1
    const payload = {
      kind: "delegation" as const, delegationId: `delegation-${serial}`, grantId: approved.grant.grantId,
      agentPath: ["run-test", "root-agent", "child"], scopes: ["files.rw" as const],
      fileRoots: [{ path: "/workspace/project", mode: "ro" as const }],
      deadlineAt: 1_300_000, issuedAt: wall, nonce: bytes(serial), ...fields,
    }
    return signRecord(Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)), signer, kid) as Delegation
  }
  return {
    clock, keys, records, audit, verifier, store, approved, make,
    advance(wallMs: number, monoMs = wallMs) { wall += wallMs; mono += BigInt(monoMs) * 1_000_000n },
  }
}

function accepted(result: DelegationResult) {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error("Expected accepted delegation")
  return result.delegation
}

describe("local delegation verification (T11)", () => {
  it("accepts a signed subset and captures immutable narrowed authority once", () => {
    const f = fixture()
    const input = f.make()
    const verified = accepted(f.verifier.verify(input, f.approved))
    expect(verified).toMatchObject({
      delegation: { delegationId: input.delegationId }, depth: 1,
      effectiveScope: { scopes: ["files.rw"], fileRoots: [{ path: "/workspace/project", mode: "ro" }] },
      deadline: { approvedWallMs: 1_000_000, approvedMonotonicNs: 10_000_000_000n, wallDeadlineMs: 1_300_000, monotonicDeadlineNs: 310_000_000_000n },
    })
    input.scopes.push("terminal")
    input.fileRoots![0].mode = "rw"
    input.agentPath.push("injected")
    expect(() => (verified.effectiveScope.scopes as string[]).push("terminal")).toThrow()
    expect(Object.isFrozen(verified.delegation.fileRoots![0])).toBe(true)
    expect(Object.isFrozen(verified.deadline)).toBe(true)
    expect(accepted(f.verifier.get(f.approved, input.delegationId))).toBe(verified)
    expect(verified.effectiveScope.scopes).toEqual(["files.rw"])
    expect(verified.effectiveScope.fileRoots).toEqual([{ path: "/workspace/project", mode: "ro" }])
    expect(verified.delegation.agentPath).toEqual(["run-test", "root-agent", "child"])
  })

  it("supports the shared raw Ed25519 public-key format", () => {
    const f = fixture()
    const verifier = new LocalDelegationVerifier({ clock: f.clock, serverId: "server-test", serverSigningPublicKey: exportEd25519PublicKey(f.keys.publicKey), audit: f.audit })
    expect(verifier.verify(f.make(), f.approved).ok).toBe(true)
  })

  it.each([
    ["scope superset", { scopes: ["files.rw", "terminal"] }],
    ["later deadline", { deadlineAt: 1_600_001 }],
    ["foreign lineage", { agentPath: ["other-run", "root-agent", "child"] }],
    ["lineage string-prefix collision", { agentPath: ["run-test", "root-agent-extra", "child"] }],
    ["foreign grant", { grantId: grantId(9) }],
    ["chained parent field", { parentDelegationId: "missing" }],
    ["future skew", { issuedAt: 1_005_001 }],
    ["past skew", { issuedAt: 994_999 }],
    ["expired signed deadline", { deadlineAt: 999_999, issuedAt: 999_998 }],
    ["long lineage", { agentPath: ["run-test", "root-agent", "a", "b", "c", "d", "e", "f", "g"] }],
    ["arbitrary task field", { taskId: "other-task" }],
  ] as const)("rejects %s", (_label, fields) => {
    const f = fixture()
    expect(f.verifier.verify(f.make(fields as unknown as Partial<Delegation>), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make(), f.approved).ok).toBe(true)
  })

  it.each([-5_000, 5_000])("accepts the inclusive %i ms issue-time skew boundary", (offset) => {
    const f = fixture()
    expect(f.verifier.verify(f.make({ issuedAt: 1_000_000 + offset }), f.approved).ok).toBe(true)
  })

  it("rejects tampering, a different signing key, and the wrong kid", () => {
    const f = fixture()
    const input = f.make()
    expect(f.verifier.verify({ ...input, deadlineAt: 1_200_000 }, f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({}, generateEd25519KeyPair().privateKey), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({}, f.keys.privateKey, "another-server"), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make(), f.approved).ok).toBe(true)
  })

  it("rejects a grant belonging to another paired server", () => {
    const f = fixture({ serverId: "other-server" })
    expect(f.verifier.verify(f.make(), f.approved)).toEqual(INVALID)
  })

  it("never replaces an accepted id, and never reuses an accepted nonce", () => {
    const f = fixture()
    const input = f.make()
    accepted(f.verifier.verify(input, f.approved))
    expect(f.verifier.verify(input, f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ delegationId: input.delegationId, deadlineAt: 1_400_000 }), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ nonce: input.nonce }), f.approved)).toEqual(INVALID)
    expect(accepted(f.verifier.get(f.approved, input.delegationId)).deadline.wallDeadlineMs).toBe(1_300_000)
  })

  it("uses nonces once across grants while delegation ids are unique within each grant", () => {
    const f = fixture()
    const input = f.make()
    accepted(f.verifier.verify(input, f.approved))
    const another = f.store.approve({ ...f.approved.grant, grantId: grantId(2) }, bytes(5))
    expect(f.verifier.verify(f.make({ grantId: another.grant.grantId, nonce: input.nonce }), another)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ grantId: another.grant.grantId, delegationId: input.delegationId }), another).ok).toBe(true)
    expect(f.verifier.get(another, "missing")).toEqual(INVALID)
  })

  it("does not consume an id or nonce from an unauthenticated rejection", () => {
    const f = fixture()
    const input = f.make()
    expect(f.verifier.verify({ ...input, deadlineAt: 1_200_000 }, f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(input, f.approved).ok).toBe(true)
  })

  it("inherits omitted roots, UI targets and install identity without broadening", () => {
    const install = { kind: "brew-cask" as const, identifier: "example", displayName: "Example", source: "https://example.test/app" }
    const f = fixture({
      scopes: ["files.rw", "ui.app", "install.typed"], uiTargets: [{ bundleId: "com.example.App" }], install,
      approvalKind: "in-app+native", durationMs: 900_000, deadlineAt: 1_900_000,
    })
    const parentInput = f.make({ scopes: ["files.rw", "ui.app", "install.typed"], fileRoots: undefined })
    // Wire records omit optional fields; explicit undefined is not canonical JSON.
    delete (parentInput as Partial<Delegation>).fileRoots
    const parent = accepted(f.verifier.verify(signRecord(parentInput, f.keys.privateKey, "server-test"), f.approved))
    expect(parent.effectiveScope).toEqual({ scopes: ["files.rw", "ui.app", "install.typed"], fileRoots: [{ path: "/workspace", mode: "rw" }], uiTargets: [{ bundleId: "com.example.App" }], install })
    // A second, deeper delegate still narrows the grant directly (depth one), inheriting what it omits.
    const child = accepted(f.verifier.verify(f.make({ agentPath: ["run-test", "root-agent", "child", "grandchild"], uiTargets: [{ bundleId: "com.example.App" }], scopes: ["files.rw", "ui.app", "install.typed"] }), f.approved))
    expect(child.depth).toBe(1)
    expect(child.effectiveScope.install).toEqual(install)
    expect(child.effectiveScope.fileRoots).toEqual([{ path: "/workspace/project", mode: "ro" }])
    expect(Object.isFrozen(child.effectiveScope.install)).toBe(true)
  })

  it.each([
    ["sibling path prefix", [{ path: "/workspace-other", mode: "ro" }]],
    ["unrelated root", [{ path: "/elsewhere", mode: "ro" }]],
    ["read-only to read-write", [{ path: "/workspace/project", mode: "rw" }]],
  ] as const)("rejects %s widening of file roots", (_label, roots) => {
    const f = fixture({ fileRoots: [{ path: "/workspace", mode: "ro" }] })
    expect(f.verifier.verify(f.make({ fileRoots: roots.map(root => ({ ...root })) }), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make(), f.approved).ok).toBe(true)
  })

  it("accepts component prefixes with trailing separators while keeping a narrowed read mode", () => {
    const f = fixture({ fileRoots: [{ path: "/workspace/", mode: "rw" }] })
    expect(f.verifier.verify(f.make({ fileRoots: [{ path: "/workspace//project/", mode: "ro" }] }), f.approved).ok).toBe(true)
  })

  it("requires the grant's roots, targets and scopes to contain every delegated restriction", () => {
    const f = fixture({ scopes: ["files.rw", "ui.app", "ui.browser"], uiTargets: [{ bundleId: "com.example.App" }, { bundleId: "com.example.Other" }], approvalKind: "in-app+native", durationMs: 900_000, deadlineAt: 1_900_000 })
    const base: Partial<Delegation> = { agentPath: ["run-test", "root-agent", "child", "grandchild"], scopes: ["files.rw", "ui.app"], uiTargets: [{ bundleId: "com.example.App" }] }
    expect(f.verifier.verify(f.make({ ...base, fileRoots: [{ path: "/workspace-other", mode: "ro" }] }), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ ...base, fileRoots: [{ path: "/elsewhere", mode: "ro" }] }), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ ...base, uiTargets: [{ bundleId: "com.example.AppExtra" }] }), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ ...base, scopes: ["files.rw", "ui.app", "terminal"] }), f.approved)).toEqual(INVALID)
    // Everything the grant holds may be delegated, including the full target list and a read-write root.
    expect(f.verifier.verify(f.make({ ...base, fileRoots: [{ path: "/workspace/project", mode: "rw" }] }), f.approved).ok).toBe(true)
    expect(f.verifier.verify(f.make({ ...base, uiTargets: [{ bundleId: "com.example.App" }, { bundleId: "com.example.Other" }] }), f.approved).ok).toBe(true)
    expect(f.verifier.verify(f.make({ ...base, scopes: ["files.rw", "ui.app", "ui.browser"] }), f.approved).ok).toBe(true)
    expect(f.verifier.verify(f.make(base), f.approved).ok).toBe(true)
  })

  it("does not infer a literal scope from computer.full", () => {
    const f = fixture({ scopes: ["computer.full"], fileRoots: undefined, approvalKind: "in-app+native", durationMs: 900_000, deadlineAt: 1_900_000 })
    expect(f.verifier.verify(f.make(), f.approved)).toEqual(INVALID)
    const input = f.make({ scopes: ["computer.full"] })
    delete (input as Partial<Delegation>).fileRoots
    expect(f.verifier.verify(signRecord(input, f.keys.privateKey, "server-test"), f.approved).ok).toBe(true)
  })

  it("delegates one level only: strict descendants of the lineage root, never a chained delegation", () => {
    const f = fixture()
    const parent = accepted(f.verifier.verify(f.make(), f.approved))
    expect(parent.depth).toBe(1)
    // The grant's own lineage root is not a delegate; neither is a sibling path.
    expect(f.verifier.verify(f.make({ agentPath: ["run-test", "root-agent"] }), f.approved)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ agentPath: ["run-test", "sibling", "child"] }), f.approved)).toEqual(INVALID)
    // Deeper descendants are still direct delegations of the grant, never of another delegation.
    const deeper = accepted(f.verifier.verify(f.make({ agentPath: [...parent.delegation.agentPath, "grandchild"] }), f.approved))
    expect(deeper.depth).toBe(1)
    expect(deeper.deadline.approvedWallMs).toBe(f.approved.approvedWallMs)
    // A parent delegation field is not part of the wire format any more: strict schema, rejected.
    const chained = { parentDelegationId: parent.delegation.delegationId, agentPath: [...parent.delegation.agentPath, "child-2"] } as unknown as Partial<Delegation>
    expect(f.verifier.verify(f.make(chained), f.approved)).toEqual(INVALID)
  })

  it.each(["suspended", "ended"] as const)("rejects new and stored delegations when grant is %s", (state) => {
    const f = fixture()
    const input = f.make()
    accepted(f.verifier.verify(input, f.approved))
    const changed = { ...f.approved, state }
    expect(f.verifier.verify(f.make(), changed)).toEqual(INVALID)
    expect(f.verifier.get(changed, input.delegationId)).toEqual(INVALID)
  })

  it.each([[300_000, 0], [0, 300_000]])("expires on either local delegation clock (wall %i, monotonic %i)", (wallMs, monoMs) => {
    const f = fixture()
    const input = f.make()
    accepted(f.verifier.verify(input, f.approved))
    f.advance(wallMs, monoMs)
    expect(f.verifier.get(f.approved, input.delegationId)).toEqual(INVALID)
  })

  it("rechecks grant clock consistency on lookup and on new verification", () => {
    const f = fixture()
    const parent = accepted(f.verifier.verify(f.make(), f.approved))
    f.advance(-5_001, 0)
    expect(f.verifier.get(f.approved, parent.delegation.delegationId)).toEqual(INVALID)
    expect(f.verifier.verify(f.make({ agentPath: [...parent.delegation.agentPath, "grandchild"] }), f.approved)).toEqual(INVALID)
  })

  it("never renews captured deadlines on repeated lookup or on a newly issued delegation", () => {
    const f = fixture()
    const parent = accepted(f.verifier.verify(f.make(), f.approved))
    f.advance(100_000)
    expect(accepted(f.verifier.get(f.approved, parent.delegation.delegationId)).deadline.monotonicDeadlineNs).toBe(310_000_000_000n)
    const child = accepted(f.verifier.verify(f.make({ agentPath: [...parent.delegation.agentPath, "grandchild"] }), f.approved))
    expect(child.deadline.monotonicDeadlineNs).toBe(310_000_000_000n)
    f.advance(199_999)
    expect(f.verifier.get(f.approved, child.delegation.delegationId).ok).toBe(true)
    f.advance(1)
    expect(f.verifier.get(f.approved, child.delegation.delegationId)).toEqual(INVALID)
  })

  it("never revives an expired delegation when a paused monotonic clock is followed by a wall rollback", () => {
    const f = fixture()
    const parent = accepted(f.verifier.verify(f.make({ deadlineAt: 1_001_000 }), f.approved))
    f.advance(1_000, 0)
    expect(f.verifier.get(f.approved, parent.delegation.delegationId)).toEqual(INVALID)
    f.advance(-1_000, 0)
    expect(f.verifier.get(f.approved, parent.delegation.delegationId)).toEqual(INVALID)
  })

  it("caps a delegation at the local grant deadline even when the signed grant time is later", () => {
    const f = fixture({ issuedAt: 1_200_000, deadlineAt: 1_800_000 })
    const verified = accepted(f.verifier.verify(f.make({ deadlineAt: 1_700_000 }), f.approved))
    expect(verified.deadline.wallDeadlineMs).toBe(1_600_000)
    expect(verified.deadline.monotonicDeadlineNs).toBe(610_000_000_000n)
  })

  it("keeps the parent's original clock anchor when narrowing after a tolerated wall change", () => {
    const f = fixture()
    f.advance(-4_000, 0)
    const parent = accepted(f.verifier.verify(f.make(), f.approved))
    expect(parent.deadline.approvedWallMs).toBe(1_000_000)
    expect(parent.deadline.approvedMonotonicNs).toBe(10_000_000_000n)
    f.advance(-2_000, 0)
    expect(f.verifier.get(f.approved, parent.delegation.delegationId)).toEqual(INVALID)
  })

  it("audits fixed decisions without input payloads, signatures, nonces or filesystem paths", () => {
    const f = fixture()
    const input = f.make()
    expect(f.verifier.verify(input, f.approved).ok).toBe(true)
    expect(f.verifier.verify({ ...input, intent: "secret intent", stdout: "secret stdout" }, f.approved)).toEqual(INVALID)
    expect(f.records).toHaveLength(2)
    expect(f.records[0]).toMatchObject({ event: "delegation.accepted", grantId: grantId(), delegationId: input.delegationId })
    expect(f.records[1]).toMatchObject({ event: "delegation.rejected", reasonCode: RejectionCode.DELEGATION_INVALID })
    const serialized = JSON.stringify(f.records)
    for (const secret of ["secret intent", "secret stdout", input.signature, input.nonce, "/workspace", "fileRoots", "args", "intent"]) expect(serialized).not.toContain(secret)
  })

  it("records real audit decisions for unsafe but protocol-valid identities without storing their text", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gora-delegation-audit-"))
    try {
      const f = fixture({ serverId: "server with space", deviceId: "device with space", profileId: "profile with space", kid: "device with space", taskId: "task with space", runId: "run with space", chatId: "chat with space" })
      const errors: unknown[] = []
      const audit = new LocalExecutorAuditLog({ filePath: join(directory, "audit.jsonl"), now: f.clock.wallNow, monotonicNow: f.clock.monotonicNow })
      const verifier = new LocalDelegationVerifier({ clock: f.clock, serverId: "server with space", serverSigningPublicKey: f.keys.publicKey, audit, onAuditError: error => { errors.push(error) } })
      const input = f.make({ delegationId: "delegation with space" }, f.keys.privateKey, "server with space")
      expect(verifier.verify(input, f.approved).ok).toBe(true)
      expect(verifier.verify(input, f.approved)).toEqual(INVALID)
      const records = await audit.list()
      expect(records).toHaveLength(2)
      expect(records.map(record => record.event).sort()).toEqual(["delegation.accepted", "delegation.rejected"])
      for (const record of records) {
        expect(record).toMatchObject({ serverId: "unknown", deviceId: "unknown", profileId: "unknown", grantId: grantId(), requestId: `req-${bytes(2)}`, approvalId: `apr-${bytes(3)}` })
        for (const field of ["taskId", "runId", "chatId", "delegationId"]) expect(record).not.toHaveProperty(field)
      }
      expect(errors).toEqual([])
      const serialized = JSON.stringify(records)
      for (const secret of ["with space", input.signature, input.nonce, "/workspace"]) expect(serialized).not.toContain(secret)
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it.each([
    ["throws", false], ["rejects", false], ["throws", true], ["rejects", true],
  ] as const)("reports a sink that %s while containing an observer throw=%s", async (failure, observerThrows) => {
    const f = fixture()
    const errors: unknown[] = []
    const unavailable = new Error("audit unavailable")
    const verifier = new LocalDelegationVerifier({
      clock: f.clock, serverId: "server-test", serverSigningPublicKey: f.keys.publicKey,
      audit: { record: () => { if (failure === "throws") throw unavailable; return Promise.reject(unavailable) } },
      onAuditError: error => { errors.push(error); if (observerThrows) throw new Error("observer failed") },
    })
    expect(verifier.verify(f.make(), f.approved).ok).toBe(true)
    expect(verifier.verify(null, f.approved)).toEqual(INVALID)
    await Promise.resolve()
    expect(errors).toEqual([unavailable, unavailable])
  })
})
