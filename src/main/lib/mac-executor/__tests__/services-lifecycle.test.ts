import { EventEmitter } from "node:events"
import { createHash, generateKeyPairSync } from "node:crypto"
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import { exportEd25519PublicKey, generateEd25519KeyPair, type CommandEnvelope, type Grant } from "../../../../shared/executor-protocol"
import { installRuntime } from "../../../runtime"
import type { SecretStore } from "../../../runtime/secret-store"
import { createTestRuntime } from "../../../runtime/testing"
import { DesktopMacExecutor } from "../lifecycle"
import { deriveExecutorId, saveExecutorSecret } from "../identity"
import type { TerminalChild } from "../capabilities/terminal"

vi.mock("electron", () => ({ dialog: { showMessageBox: async () => ({ response: 1 }) }, systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => "granted" }, shell: { trashItem: async () => undefined } }))

class FakeChild extends EventEmitter {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough()
  constructor(readonly pid: number) { super() }
  exit(code = 0) { this.emit("exit", code, null); this.emit("close", code, null) }
}
class FakeMonitor extends EventEmitter {}

describe("Mac executor: managed services and the locked screen", () => {
  const directories: string[] = [], executors: DesktopMacExecutor[] = []
  afterEach(async () => {
    vi.unstubAllGlobals()
    for (const executor of executors.splice(0)) await executor.shutdown()
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const calls = { decrypt: 0, connection: 0 }
  const secrets: SecretStore = {
    backend: "electron-safe-storage", isAvailable: () => true, isProtected: () => true,
    encryptString: plain => Buffer.from(`t:${plain}`), decryptString: cipher => { calls.decrypt++; return cipher.toString().slice(2) },
  }
  const signing = generateEd25519KeyPair()
  const server = { serverSigningPublicKey: exportEd25519PublicKey(signing.publicKey), serverAgreementPublicKey: generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x! }
  const config = { baseUrl: "http://127.0.0.1:1/", deviceToken: "t", profileId: "profile-owner", label: "Server", ownerId: "owner" }

  /** A paired Mac with plain access on, already shut down once: the next launch is the restart. */
  async function setup() {
    calls.decrypt = 0; calls.connection = 0
    const directory = await mkdtemp(join(tmpdir(), "gora-executor-services-")); directories.push(directory)
    const runtime = createTestRuntime({ profileRoot: directory, secrets }); installRuntime(runtime)
    const stateDirectory = join(runtime.host.paths.data, "mac-executor")
    await mkdir(stateDirectory, { recursive: true })
    await saveExecutorSecret(join(stateDirectory, "settings.bin"), secrets, { enabled: true })
    const home = await realpath(runtime.host.paths.home).catch(() => runtime.host.paths.home)
    const children: FakeChild[] = [], kills: Array<[number, unknown]> = [], gone = new Set<number>(), survivors = { stubborn: false }
    let nextPid = 50_000
    const terminalOptions = {
      spawn: (_program: string, _args: string[]) => { const child = new FakeChild(nextPid++); children.push(child); return child as TerminalChild },
      listProcesses: async () => children.filter(child => !gone.has(child.pid)).map(child => ({ pid: child.pid, ppid: process.pid, pgid: child.pid, name: "node" })),
      kill: (pid: number, signal: NodeJS.Signals | 0) => {
        kills.push([pid, signal])
        const child = children.find(entry => entry.pid === Math.abs(pid))
        if (signal === 0 && child && gone.has(child.pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
        if (signal === "SIGKILL" && child && !survivors.stubborn) { gone.add(child.pid); child.exit(137) }
      },
      sleep: async () => {}, serviceSettleMs: 5,
      access: async () => {}, realpath: async (path: string) => path,
    }
    const launch = async (extra: Record<string, unknown> = {}) => {
      const executor = new DesktopMacExecutor({ dataDirectory: runtime.host.paths.data, userDataDirectory: runtime.host.paths.userData, homeDirectory: home, vaultPolicy: { cacheDirectory: join(directory, "vault-cache"), privateVolumeMountPoint: join(directory, "private-mount") }, getConnection: async () => { calls.connection++; return config }, getWindow: () => null, registerNativeSurfaces: false, terminalOptions, ...extra } as never)
      executors.push(executor)
      await executor.initialize(); await executor.whenPlainStateWritten()
      return executor
    }
    const first = await launch()
    await first.restoreAccess()
    const identity = await first.pairings.loadOrCreateIdentity()
    const fingerprint = createHash("sha256").update(Buffer.from(server.serverSigningPublicKey, "base64url")).update(Buffer.from(identity.signingPublicKey, "base64url")).update(config.profileId, "utf8").digest("base64url").slice(0, 12)
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ serverId: deriveExecutorId(server.serverSigningPublicKey, "srv-"), profileId: config.profileId, ...server, pairingId: "pair-one", fingerprint }), { status: 200 }))
    await first.pair(); await first.whenPlainStateWritten()
    await first.shutdown()
    calls.decrypt = 0; calls.connection = 0
    return { launch, stateDirectory, first, children, kills, gone, survivors, home }
  }

  // --- services -----------------------------------------------------------------------------------------------------
  const token = (n = 1) => Buffer.alloc(16, n).toString("base64url")
  const id = (prefix: string, n = 1) => `${prefix}-${token(n)}`
  function approve(executor: DesktopMacExecutor, standing: boolean, n = 1) {
    const now = Date.now()
    const grant = { version: 1, kind: "grant", grantId: id("grt", n), requestId: id("req", n), requestHash: "1".repeat(64), serverId: "server", deviceId: "mac", profileId: "profile-owner", ownerId: "owner", taskId: "task", runId: "run", chatId: "chat", lineageRoot: ["root"], scopes: ["terminal"], approvalId: id("apr", n), approvalKind: standing ? "standing" : "in-app+native", issuedAt: now, deadlineAt: now + 3_600_000, durationMs: 3_600_000, endsWithTask: !standing, nonce: token(n), alg: "Ed25519", kid: "mac", signature: Buffer.alloc(64).toString("base64url") } as Grant
    executor.grants.approve(grant, token())
    return grant
  }
  async function startService(executor: DesktopMacExecutor, grant: Grant, name = "dev") {
    const now = Date.now()
    const command = { version: 1, kind: "cmd", commandId: id("cmd", Math.floor(Math.random() * 200) + 20), sessionId: token(), sequence: 1, issuedAt: now, expiresAt: now + 60_000, grantId: grant.grantId, agentPath: ["root"], taskId: "task", runId: "run", scope: "terminal", op: "service.start", args: { name, argv: ["/bin/sh", "-c", "serve"], port: 8090 } } as CommandEnvelope
    const result = await executor.terminalCapability!.execute(command, { scopes: ["terminal"] }, { signal: new AbortController().signal })
    if (!result.ok) throw new Error(`start failed: ${JSON.stringify(result)}`)
    return (result.data as { serviceId: string }).serviceId
  }
  const settle = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))
  async function connected() {
    const fixture = await setup()
    const executor = await fixture.launch()
    await executor.whenAutoRestored()
    expect(executor.terminalCapability).toBeDefined()
    return { ...fixture, executor }
  }

  it("the owner's Stop (all) stops every service with owner-stop, and the panel state shows them stopped", async () => {
    const { executor } = await connected()
    const grant = approve(executor, false)
    await startService(executor, grant, "a"); await startService(executor, grant, "b")
    expect(executor.getState().services).toHaveLength(2)
    expect(executor.getState().services!.every(row => row.state === "running")).toBe(true)
    executor.stop()
    await settle(); await executor.grants.whenIdle()
    expect(executor.getState().services!.map(row => [row.state, row.stopReason])).toEqual([["stopped", "owner-stop"], ["stopped", "owner-stop"]])
  })

  it("a per-service Stop stops only that one", async () => {
    const { executor } = await connected()
    const grant = approve(executor, false)
    const a = await startService(executor, grant, "a"); await startService(executor, grant, "b")
    expect(await executor.stopService(a)).toEqual({ ok: true })
    const rows = executor.getState().services!
    expect(rows.find(row => row.serviceId === a)).toMatchObject({ state: "stopped", stopReason: "owner-stop" })
    expect(rows.filter(row => row.state === "running")).toHaveLength(1)
    expect(await executor.stopService("svc-nothing")).toEqual({ ok: false })
  })

  it("switching Mac access off stops every service (access-ended)", async () => {
    const { executor } = await connected()
    const grant = approve(executor, false)
    await startService(executor, grant)
    await executor.setEnabled(false)
    await settle(); await executor.grants.whenIdle()
    expect(executor.terminalCapability!.hasRunningServices()).toBe(false)
    expect(executor.terminalCapability!.listServices()[0]).toMatchObject({ state: "stopped", stopReason: "access-ended" })
  })

  it("quitting Gora stops every service (app-quit) and waits for it: no survivors", async () => {
    const { executor, kills } = await connected()
    const grant = approve(executor, false)
    await startService(executor, grant, "a"); await startService(executor, grant, "b")
    await executor.shutdown()
    expect(executor.terminalCapability!.hasRunningServices()).toBe(false)
    expect(executor.terminalCapability!.listServices().map(row => row.stopReason)).toEqual(["app-quit", "app-quit"])
    expect(kills.filter(([, signal]) => signal === "SIGKILL")).toHaveLength(2)
  })

  it("quitting with a group that cannot be killed reports the survivor in the audit like a command does, and never restarts it", async () => {
    const { executor, survivors, children } = await connected()
    survivors.stubborn = true
    await startService(executor, approve(executor, false))
    await executor.shutdown()
    expect(executor.terminalCapability!.listServices()[0]).toMatchObject({ state: "stopped", stopReason: "app-quit", survivors: [{ pid: 50_000 }] })
    expect(children).toHaveLength(1)
  })

  it("under standing access a service outlives Mac sleep and a lost link; ending standing access stops it", async () => {
    const { executor } = await connected()
    expect(await executor.enableStandingFromCard(["terminal"])).toBe(true)
    const grant = approve(executor, true)
    await startService(executor, grant)
    executor.grants.suspendForSleep()
    await executor.grants.whenIdle(); await settle()
    expect(executor.getState().services![0]!.state).toBe("running")
    await executor.setStanding(null)
    await settle(); await executor.grants.whenIdle()
    expect(executor.getState().services![0]).toMatchObject({ state: "stopped", stopReason: "access-ended" })
  })

  it("a task grant's service does not outlive Mac sleep", async () => {
    const { executor } = await connected()
    await startService(executor, approve(executor, false))
    executor.grants.suspendForSleep()
    await executor.grants.whenIdle(); await settle()
    expect(executor.getState().services![0]).toMatchObject({ state: "stopped", stopReason: "access-ended" })
  })

  it("the owner's Stop from another device (ownerStop) ends standing access and its services", async () => {
    const { executor } = await connected()
    await executor.enableStandingFromCard(["terminal"])
    await startService(executor, approve(executor, true))
    await executor.ownerStop()
    await settle(); await executor.grants.whenIdle()
    expect(executor.getState().standing).toBeUndefined()
    expect(executor.getState().services![0]).toMatchObject({ state: "stopped" })
  })

  it("pausing standing access for the private vault stops its services", async () => {
    const { executor } = await connected()
    await executor.enableStandingFromCard(["terminal"])
    await startService(executor, approve(executor, true))
    await executor.pauseForVault()
    await settle(); await executor.grants.whenIdle()
    expect(executor.getState().services![0]).toMatchObject({ state: "stopped", stopReason: "access-ended" })
  })

  it("a service that outlived its COMPLETED task still counts as broad control: it blocks the private vault until stopped, and a vault pause stops it", async () => {
    const { executor } = await connected()
    const grant = approve(executor, false)
    const serviceId = await startService(executor, grant)
    executor.grants.taskCompleted(grant.grantId, "run")
    await settle(); await executor.grants.whenIdle()
    expect(executor.getState().services![0]).toMatchObject({ state: "running" })
    expect(executor.hasBroadGrant()).toBe(true)
    expect(executor.broadControlQuiescent()).toBe(false)
    expect(await executor.stopService(serviceId)).toMatchObject({ ok: true })
    expect(executor.broadControlQuiescent()).toBe(true)

    await executor.enableStandingFromCard(["terminal"])
    const later = approve(executor, false, 2)
    await startService(executor, later, "again")
    executor.grants.taskCompleted(later.grantId, "run")
    await settle(); await executor.grants.whenIdle()
    expect(executor.terminalCapability!.hasRunningServices()).toBe(true)
    await executor.pauseForVault()
    await settle(); await executor.grants.whenIdle()
    expect(executor.terminalCapability!.hasRunningServices()).toBe(false)
  })

  describe("leftovers of an earlier launch: shown, never signalled", () => {
    const entryFor = (pid: number, over: Record<string, unknown> = {}) => ({ pid, pgid: pid, started: "Fri Nov 27 10:00:00 2026", program: "node", name: "dev", command: "npm run dev", cwd: "/Users/o/app", ...over })
    const world = (leader: { pgid: number; started: string; command: string } | null, members: number[]) => {
      const state = { leader, members }
      return { state, ledgerOptions: { inspect: async (pid: number) => pid === 4001 ? state.leader : null, members: async () => state.members, sleep: async () => {} } }
    }
    const realSignals = (kills: Array<[number, unknown]>) => kills.filter(([, signal]) => signal !== 0)

    it("a live process of the last run is shown with its pids, the manual hint data and a one-time notice; nothing is signalled; dismiss removes it and audits", async () => {
      const fixture = await setup()
      await writeFile(join(fixture.stateDirectory, "services.json"), JSON.stringify([entryFor(4001)]))
      const w = world({ pgid: 4001, started: "Fri Nov 27 10:00:00 2026", command: "/usr/local/bin/node" }, [4001, 4002])
      const executor = await fixture.launch({ ledgerOptions: w.ledgerOptions })
      await vi.waitFor(() => expect(executor.getState().services?.length).toBe(1))
      expect(executor.getState().services![0]).toMatchObject({ serviceId: "left-4001", name: "dev", command: "npm run dev", cwd: "/Users/o/app", leftover: true, canDismiss: true, leftoverPids: [4001, 4002] })
      expect(executor.getState().launchLeftovers).toBe(true)
      expect(executor.hasBroadGrant()).toBe(true)
      expect(await executor.dismissService("launch-notice")).toEqual({ ok: true })
      expect(executor.getState().launchLeftovers).toBeUndefined()
      expect(await executor.dismissService("left-4001")).toEqual({ ok: true })
      expect(executor.getState().services).toEqual([])
      expect(executor.hasBroadGrant()).toBe(false)
      expect(realSignals(fixture.kills)).toEqual([])
      expect(JSON.parse(await readFile(join(fixture.stateDirectory, "services.json"), "utf8"))).toEqual([])
      await vi.waitFor(async () => {
        const log = await readFile(join(fixture.stateDirectory, "audit.jsonl"), "utf8").catch(() => "")
        expect(log).toContain("service.leftover.dismissed")
        expect(log).toContain("service.leftover")
      })
    })

    it("Check again signals nothing: the row stays while the processes live and clears once they are gone", async () => {
      const fixture = await setup()
      await writeFile(join(fixture.stateDirectory, "services.json"), JSON.stringify([entryFor(4001)]))
      const w = world({ pgid: 4001, started: "Fri Nov 27 10:00:00 2026", command: "/bin/zsh" }, [4001, 4002])
      const executor = await fixture.launch({ ledgerOptions: w.ledgerOptions })
      await vi.waitFor(() => expect(executor.getState().services?.length).toBe(1))
      expect(await executor.stopService("left-4001")).toMatchObject({ ok: false, pids: [4001, 4002] })
      w.state.members = [4002]; w.state.leader = null
      expect(await executor.stopService("left-4001")).toMatchObject({ ok: false, pids: [4002] })
      expect(executor.getState().services![0]).toMatchObject({ leftoverPids: [4002] })
      w.state.members = []
      expect(await executor.stopService("left-4001")).toEqual({ ok: true })
      expect(executor.getState().services).toEqual([])
      expect(realSignals(fixture.kills)).toEqual([])
    })

    it("an entry whose group is empty is dropped: nothing shown, no notice, nothing signalled", async () => {
      const fixture = await setup()
      await writeFile(join(fixture.stateDirectory, "services.json"), JSON.stringify([entryFor(4001)]))
      const w = world(null, [])
      const executor = await fixture.launch({ ledgerOptions: w.ledgerOptions })
      await vi.waitFor(async () => expect(JSON.parse(await readFile(join(fixture.stateDirectory, "services.json"), "utf8"))).toEqual([]))
      expect(executor.getState().services).toEqual([])
      expect(executor.getState().launchLeftovers).toBeUndefined()
      expect(realSignals(fixture.kills)).toEqual([])
    })
  })

  // --- a locked screen at launch ------------------------------------------------------------------------------------
  describe("a locked screen at launch", () => {
    const LOCKED = "Доступ восстановится, когда вы вернётесь к Mac"
    it("reads NOTHING while locked, keeps the plain state and says why; the unlock restores it once", async () => {
      const { launch } = await setup()
      const monitor = new FakeMonitor()
      const probe = vi.fn(async () => true as boolean | undefined)
      const executor = await launch({ screenLocked: probe, powerMonitor: monitor })
      await executor.whenAutoRestored()
      expect(probe).toHaveBeenCalledTimes(1)
      expect(calls.decrypt).toBe(0)
      expect(calls.connection).toBe(0)
      expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true, error: LOCKED, pairedServer: { profileId: "profile-owner" } })
      monitor.emit("unlock-screen")
      await executor.whenAutoRestored()
      expect(calls.decrypt).toBeGreaterThan(0)
      expect(executor.getState()).toMatchObject({ enabled: true })
      expect(executor.getState().restoreRequired).toBeUndefined()
      expect(executor.getState().error).toBeUndefined()
      const reads = calls.decrypt, connects = calls.connection
      monitor.emit("lock-screen"); monitor.emit("unlock-screen")
      await executor.whenAutoRestored(); await settle()
      expect(calls.decrypt).toBe(reads); expect(calls.connection).toBe(connects)
    })

    it("an unlocked screen restores exactly as before", async () => {
      const { launch } = await setup()
      const executor = await launch({ screenLocked: async () => false, powerMonitor: new FakeMonitor() })
      await executor.whenAutoRestored()
      expect(calls.decrypt).toBeGreaterThan(0)
      expect(executor.getState()).toMatchObject({ enabled: true })
      expect(executor.getState().error).toBeUndefined()
    })

    it("a probe that cannot tell proceeds as today, unless the lock-screen event was seen", async () => {
      for (const failing of [async () => undefined, async () => { throw new Error("ioreg missing") }]) {
        const { launch } = await setup()
        const executor = await launch({ screenLocked: failing, powerMonitor: new FakeMonitor() })
        await executor.whenAutoRestored()
        expect(calls.decrypt).toBeGreaterThan(0)
        expect(executor.getState()).toMatchObject({ enabled: true })
        await executor.shutdown()
      }
      const { launch } = await setup()
      const monitor = new FakeMonitor()
      const executor = await launch({ screenLocked: async () => { monitor.emit("lock-screen"); return undefined }, powerMonitor: monitor })
      await executor.whenAutoRestored()
      expect(calls.decrypt).toBe(0)
      expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true, error: LOCKED })
    })

    it("a locked answer that is already old (unlocked while it was being read) does not wait for an unlock that already happened", async () => {
      const { launch } = await setup()
      const monitor = new FakeMonitor()
      const executor = await launch({ screenLocked: async () => { monitor.emit("unlock-screen"); return true }, powerMonitor: monitor })
      await executor.whenAutoRestored()
      expect(calls.decrypt).toBeGreaterThan(0)
      expect(executor.getState()).toMatchObject({ enabled: true })
    })

    it("the owner's click on «Восстановить доступ» still reads at once while locked, and the later unlock does not restore twice", async () => {
      const { launch } = await setup()
      const monitor = new FakeMonitor()
      const executor = await launch({ screenLocked: async () => true, powerMonitor: monitor })
      await executor.whenAutoRestored()
      expect(calls.decrypt).toBe(0)
      await executor.restoreAccess()
      expect(calls.decrypt).toBeGreaterThan(0)
      expect(executor.getState()).toMatchObject({ enabled: true })
      const reads = calls.decrypt, connects = calls.connection
      monitor.emit("unlock-screen")
      await executor.whenAutoRestored(); await settle()
      expect(calls.decrypt).toBe(reads); expect(calls.connection).toBe(connects)
    })

    it("a restore skipped because the last one hung is retried at the next unlock, without a click", async () => {
      const { launch, stateDirectory } = await setup()
      await writeFile(join(stateDirectory, "restore-attempt.json"), JSON.stringify({ startedAt: Date.now() - 60_000 }))
      const monitor = new FakeMonitor()
      const executor = await launch({ screenLocked: async () => false, powerMonitor: monitor })
      await executor.whenAutoRestored()
      expect(calls.decrypt).toBe(0)
      expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true })
      monitor.emit("unlock-screen")
      await executor.whenAutoRestored()
      expect(calls.decrypt).toBeGreaterThan(0)
      expect(executor.getState()).toMatchObject({ enabled: true })
      await expect(stat(join(stateDirectory, "restore-attempt.json"))).rejects.toMatchObject({ code: "ENOENT" })
      const reads = calls.decrypt
      monitor.emit("unlock-screen")
      await executor.whenAutoRestored(); await settle()
      expect(calls.decrypt).toBe(reads)
    })

    it("quitting stops listening for the lock events", async () => {
      const { launch } = await setup()
      const monitor = new FakeMonitor()
      const executor = await launch({ screenLocked: async () => true, powerMonitor: monitor })
      await executor.whenAutoRestored()
      expect(monitor.listenerCount("unlock-screen")).toBe(1)
      await executor.shutdown()
      expect(monitor.listenerCount("unlock-screen")).toBe(0)
      expect(monitor.listenerCount("lock-screen")).toBe(0)
    })
  })
})
