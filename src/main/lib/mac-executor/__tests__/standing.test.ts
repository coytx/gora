import { describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { generateEd25519KeyPair, grantSchema, signRecord, verifyRecord, type AccessRequest, type CommandEnvelope, type Grant, type Scope } from "../../../../shared/executor-protocol"
import { admit, type AdmissionContext } from "../admission"
import { ExecutorApprovalBroker } from "../approval-broker"
import { runBindingRejection } from "../capabilities/authority"
import { LocalDelegationVerifier } from "../delegation"
import { GrantStore } from "../grant-store"
import { ExecutorIndicator } from "../indicator"

const token = (n: number) => Buffer.alloc(16, n).toString("base64url")
const mac = generateEd25519KeyPair(), server = generateEd25519KeyPair()
const HOME = "/Users/owner"
function request(scopes: Scope[], extra: Record<string, unknown> = {}, n = 1): AccessRequest {
  const now = 1_000_000
  return signRecord({ version: 1, kind: "access.request", requestId: `req-${token(n)}`, serverId: "srv-test", profileId: "profile", deviceId: "macexec-test", ownerId: "owner", taskId: "task", runId: "run", chatId: "chat", agent: { agentId: "agent", name: "Test", engine: "codex" }, lineageRoot: ["run"], scopes, intent: "maintenance", issuedAt: now, expiresAt: now + 600_000, nonce: token(n + 100), ...extra }, server.privateKey, "srv-test") as AccessRequest
}
function broker(standing: { scopes: Scope[]; deadlineAt: number | null } | null, home = HOME) {
  const clock = { wallNow: () => 1_000_000, monotonicNow: () => 1_000_000n }
  const grants = new GrantStore({ clock, autoStartTimers: false })
  const publish = vi.fn(), nativeConfirm = vi.fn(async () => true)
  const b = new ExecutorApprovalBroker({ grants, clock, identity: { deviceId: "macexec-test", signingPrivateKey: mac.privateKey }, peer: { serverId: "srv-test", profileId: "profile", ownerId: "owner", signingPublicKey: server.publicKey, label: "Server" }, vault: { state: () => ({ state: "unknown" }) }, publish, nativeConfirm, standing: () => standing && { ...standing, homeDirectory: home } })
  return { b, grants, publish, nativeConfirm }
}
const ctx = () => ({ sessionId: token(50), signal: new AbortController().signal })

describe("standing mode on the Mac", () => {
  it("auto-approves covered requests with a Mac-signed grant that outlives the run, without any dialog", async () => {
    const f = broker({ scopes: ["terminal", "files.rw"], deadlineAt: null })
    const decision = await f.b.request(request(["terminal", "files.rw"], { fileRoots: [{ path: `${HOME}/code`, mode: "rw" }] }), ctx())
    expect(decision.decision).toBe("approved")
    if (decision.decision !== "approved") return
    const grant = decision.grant
    expect(grant).toMatchObject({ approvalKind: "standing", endsWithTask: false, durationMs: 24 * 60 * 60_000 })
    expect(grantSchema.safeParse(grant).success).toBe(true)
    expect(verifyRecord(grant, mac.publicKey, "macexec-test")).toBe(true)
    expect(f.publish).not.toHaveBeenCalled()
    expect(f.nativeConfirm).not.toHaveBeenCalled()
    // Task completion does not end a standing grant.
    expect(f.grants.taskCompleted(grant.grantId, "run")).toMatchObject({ ok: true })
    f.grants.close()
  })

  it("caps the grant at the standing deadline and falls back to the dialog when it is nearly over", async () => {
    const f = broker({ scopes: ["terminal"], deadlineAt: 1_000_000 + 8 * 60 * 60_000 })
    const decision = await f.b.request(request(["terminal"]), ctx())
    expect(decision.decision === "approved" && decision.grant.durationMs).toBe(8 * 60 * 60_000)
    const late = broker({ scopes: ["terminal"], deadlineAt: 1_000_000 + 30_000 })
    void late.b.request(request(["terminal"], {}, 2), ctx())
    await Promise.resolve()
    expect(late.publish).toHaveBeenCalled()
    expect(late.grants.snapshots()).toHaveLength(0)
    late.b.close(); f.grants.close(); late.grants.close()
  })

  it("never auto-approves scopes outside the mode, computer.full, or roots outside the home", async () => {
    for (const [req, n] of [[request(["ui.browser"], {}, 3), 3], [request(["computer.full"], {}, 4), 4], [request(["files.rw"], { fileRoots: [{ path: "/Volumes/External", mode: "rw" }] }, 5), 5]] as const) {
      const f = broker({ scopes: ["terminal", "files.rw"], deadlineAt: null })
      void f.b.request(req, ctx())
      await Promise.resolve()
      expect(f.publish, `request ${n}`).toHaveBeenCalled()
      expect(f.grants.snapshots()).toHaveLength(0)
      f.b.close(); f.grants.close()
    }
  })

  it("sends terminals, IDEs and script hosts as UI targets to the owner dialog, other apps stay automatic", async () => {
    let n = 60
    for (const bundleId of ["com.apple.Terminal", "com.googlecode.iterm2", "com.apple.ScriptEditor2", "com.apple.Automator", "com.jetbrains.intellij", "com.microsoft.VSCode"]) {
      const f = broker({ scopes: ["ui.app"], deadlineAt: null })
      void f.b.request(request(["ui.app"], { uiTargets: [{ bundleId: "com.apple.TextEdit" }, { bundleId }] }, n++), ctx())
      await Promise.resolve()
      expect(f.publish, bundleId).toHaveBeenCalled()
      expect(f.grants.snapshots()).toHaveLength(0)
      f.b.close(); f.grants.close()
    }
    const ok = broker({ scopes: ["ui.app"], deadlineAt: null })
    expect((await ok.b.request(request(["ui.app"], { uiTargets: [{ bundleId: "com.apple.TextEdit" }] }, n), ctx())).decision).toBe("approved")
    ok.grants.close()
  })

  it("compares real paths: a symlink in the home folder to another volume, or '..', goes to the dialog", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "standing-home-"))), home = join(base, "home"), outside = join(base, "volume")
    mkdirSync(join(home, "code"), { recursive: true }); mkdirSync(outside)
    symlinkSync(outside, join(home, "SSD"))
    try {
      let n = 80
      for (const path of [join(home, "SSD"), join(home, "SSD", "project")]) {
        const f = broker({ scopes: ["files.rw"], deadlineAt: null }, home)
        void f.b.request(request(["files.rw"], { fileRoots: [{ path, mode: "rw" }] }, n++), ctx())
        await Promise.resolve()
        expect(f.publish, path).toHaveBeenCalled()
        expect(f.grants.snapshots()).toHaveLength(0)
        f.b.close(); f.grants.close()
      }
      // '..' never reaches standing mode (the request schema refuses it).
      const dots = broker({ scopes: ["files.rw"], deadlineAt: null }, home)
      expect((await dots.b.request(request(["files.rw"], { fileRoots: [{ path: `${home}/../volume`, mode: "rw" }] }, n++), ctx())).decision).toBe("denied")
      expect(dots.grants.snapshots()).toHaveLength(0)
      dots.grants.close()
      for (const path of [join(home, "code"), join(home, "new-folder", "deep"), home]) {
        const f = broker({ scopes: ["files.rw"], deadlineAt: null }, home)
        expect((await f.b.request(request(["files.rw"], { fileRoots: [{ path, mode: "rw" }] }, n++), ctx())).decision, path).toBe("approved")
        f.grants.close()
      }
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  it("keeps the per-request dialog when standing mode is off", async () => {
    const f = broker(null)
    void f.b.request(request(["terminal"]), ctx())
    await Promise.resolve()
    expect(f.publish).toHaveBeenCalledOnce()
    f.b.close(); f.grants.close()
  })

  it("schema: standing grants may not include computer.full, end with a task, or exceed a day", () => {
    const base = { version: 1, kind: "grant", grantId: `grt-${token(9)}`, requestId: `req-${token(9)}`, requestHash: Buffer.alloc(32).toString("base64url"), serverId: "srv", profileId: "p", deviceId: "macexec", ownerId: "o", taskId: "t", runId: "r", chatId: "c", lineageRoot: ["r"], scopes: ["terminal"], approvalId: `apr-${token(9)}`, approvalKind: "standing", issuedAt: 1, deadlineAt: 1 + 3_600_000, durationMs: 3_600_000, endsWithTask: false, nonce: token(9) }
    const sign = (value: Record<string, unknown>) => signRecord(value as Grant, mac.privateKey, "macexec")
    expect(grantSchema.safeParse(sign(base)).success).toBe(true)
    expect(grantSchema.safeParse(sign({ ...base, scopes: ["computer.full"] })).success).toBe(false)
    expect(grantSchema.safeParse(sign({ ...base, endsWithTask: true })).success).toBe(false)
    expect(grantSchema.safeParse(sign({ ...base, durationMs: 25 * 3_600_000, deadlineAt: 1 + 25 * 3_600_000 })).success).toBe(false)
    // Per-run broad grants keep the 15/30/60-minute rule.
    expect(grantSchema.safeParse(sign({ ...base, approvalKind: "in-app+native", endsWithTask: true, durationMs: 7_200_000, deadlineAt: 1 + 7_200_000 })).success).toBe(false)
    expect(grantSchema.safeParse(sign({ ...base, approvalKind: "in-app+native", endsWithTask: true })).success).toBe(true)
  })

  it("admission lets any run use a standing grant but still pins delegations and per-run grants", () => {
    let wall = 1_000_000
    const clock = { wallNow: () => wall, monotonicNow: () => BigInt(wall) * 1_000_000n }
    const grants = new GrantStore({ clock, autoStartTimers: false })
    const make = (kind: "standing" | "in-app", n: number) => signRecord({ version: 1, kind: "grant", grantId: `grt-${token(n)}`, requestId: `req-${token(n)}`, requestHash: Buffer.alloc(32).toString("base64url"), serverId: "srv-test", profileId: "profile", deviceId: "macexec-test", ownerId: "owner", taskId: "task", runId: "run", chatId: "chat", lineageRoot: ["run"], scopes: ["ui.browser"], approvalId: `apr-${token(n)}`, approvalKind: kind, issuedAt: wall, deadlineAt: wall + 600_000, durationMs: 600_000, endsWithTask: kind !== "standing", nonce: token(n) }, mac.privateKey, "macexec-test") as Grant
    const standing = make("standing", 11), perRun = make("in-app", 12), session = token(13)
    grants.approve(standing, session); grants.approve(perRun, session)
    const context: AdmissionContext = { session: { sessionId: session, serverId: "srv-test", deviceId: "macexec-test", profileId: "profile", homeDirectory: HOME }, clock, grantStore: grants, delegations: new LocalDelegationVerifier({ clock, serverId: "srv-test", serverSigningPublicKey: server.publicKey, audit: { record: async () => ({}) as never } }), vaultGate: { state: () => ({ state: "unknown" }) }, permissions: { check: () => true }, audit: { record: async () => ({}) as never } }
    let seq = 0
    const cmd = (grantId: string): CommandEnvelope => ({ version: 1, kind: "cmd", commandId: `cmd-${token(20 + ++seq)}`, sessionId: session, sequence: seq, issuedAt: wall, expiresAt: wall + 10_000, grantId, agentPath: ["other-root", "other-run"], taskId: "other-root", runId: "other-run", scope: "ui.browser", op: "browser.navigate", args: { url: "https://example.test" } } as CommandEnvelope)
    expect(admit(cmd(standing.grantId), context)).toMatchObject({ ok: true })
    expect(admit(cmd(perRun.grantId), context)).toMatchObject({ ok: false })
    expect(runBindingRejection(standing, { taskId: "x", runId: "y", agentPath: ["z"] })).toBeUndefined()
    expect(runBindingRejection(perRun, { taskId: "x", runId: "y", agentPath: ["z"] })).toBe("WRONG_TASK")
    wall += 1
    grants.close()
  })

  it("pausing for the vault stops running work without ending the grant", async () => {
    const grants = new GrantStore({ autoStartTimers: false })
    const now = Date.now()
    const grant = signRecord({ version: 1, kind: "grant", grantId: `grt-${token(30)}`, requestId: `req-${token(30)}`, requestHash: Buffer.alloc(32).toString("base64url"), serverId: "srv", profileId: "p", deviceId: "macexec", ownerId: "o", taskId: "t", runId: "r", chatId: "c", lineageRoot: ["r"], scopes: ["terminal"], approvalId: `apr-${token(30)}`, approvalKind: "standing", issuedAt: now, deadlineAt: now + 3_600_000, durationMs: 3_600_000, endsWithTask: false, nonce: token(30) }, mac.privateKey, "macexec") as Grant
    grants.approve(grant, token(31))
    const stop = vi.fn(async () => ({ outcome: "ABORTED" as const }))
    grants.registerOwnedWork(grant.grantId, { id: "process", kind: "process-group", stop })
    expect(grants.broadControlQuiescent()).toBe(false)
    grants.interruptOwnedWork(grant.grantId)
    await grants.whenIdle()
    expect(stop).toHaveBeenCalledOnce()
    expect(grants.getStatus(grant.grantId).ok).toBe(true)
    // The vault may open while paused: standing grants are ignored, work has stopped.
    expect(grants.broadControlQuiescent({ ignoreStanding: true })).toBe(true)
    expect(grants.broadControlQuiescent()).toBe(false)
    grants.close()
  })

  it("tray shows standing mode in Russian with pause, resume and stop", () => {
    const entries: any[] = [], labels: string[] = []
    const actions = { stop: vi.fn(), stopStanding: vi.fn(), pauseForVault: vi.fn(), resumeAfterVault: vi.fn() }
    const indicator = new ExecutorIndicator({ update: (label, items) => { labels.push(label); entries.splice(0, entries.length, ...items) }, dispose() {} }, actions)
    indicator.update({ enabled: true, connection: "connected", grants: [], requests: [], handoffs: [], standing: { scopes: ["terminal"], duration: "until-off", startedAt: 1, deadlineAt: null, vaultPaused: false } })
    expect(labels.at(-1)).toBe("Доступ ИИ к Mac включён")
    expect(entries.find(e => e.label === "Включён постоянно").submenu.map((e: any) => e.label)).toEqual(["Что разрешено", "Терминал"])
    entries.find(e => e.label?.startsWith("Пауза")).click()
    expect(actions.pauseForVault).toHaveBeenCalled()
    entries.find(e => e.label === "Выключить").click()
    expect(actions.stop).toHaveBeenCalled(); expect(actions.stopStanding).toHaveBeenCalled()
    indicator.update({ enabled: true, connection: "connected", grants: [], requests: [], handoffs: [], standing: { scopes: ["terminal"], duration: "8h", startedAt: 1, deadlineAt: Date.now() + 3_600_000, vaultPaused: true } })
    expect(labels.at(-1)).toBe("Доступ ИИ к Mac на паузе")
    entries.find(e => e.label?.startsWith("Закрыть облако")).click()
    expect(actions.resumeAfterVault).toHaveBeenCalled()
  })
})
