import { EventEmitter } from "node:events"
import { createHash, generateKeyPairSync } from "node:crypto"
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { exportEd25519PublicKey, generateEd25519KeyPair } from "../../../../shared/executor-protocol"
import { installRuntime } from "../../../runtime"
import type { SecretStore } from "../../../runtime/secret-store"
import { createTestRuntime } from "../../../runtime/testing"
import { DesktopMacExecutor } from "../lifecycle"
import { deriveExecutorId, saveExecutorSecret } from "../identity"

vi.mock("electron", () => ({ dialog: { showMessageBox: async () => ({ response: 1 }) }, systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => "granted" }, shell: { trashItem: async () => {}, openExternal: async () => {} } }))

// Plain access (no standing mode at all) comes back after every restart without the owner opening anything.
describe("the launch-time Keychain read waits for the owner to be at the Mac", () => {
  const directories: string[] = [], executors: DesktopMacExecutor[] = []
  afterEach(async () => {
    vi.unstubAllGlobals()
    for (const executor of executors.splice(0)) await executor.shutdown()
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const calls = { decrypt: 0, connection: 0 }
  const keychain = { broken: false }
  const secrets: SecretStore = {
    backend: "electron-safe-storage", isAvailable: () => true, isProtected: () => true,
    encryptString: plain => Buffer.from(`t:${plain}`),
    decryptString: cipher => { calls.decrypt++; if (keychain.broken) throw new Error("keychain said no"); return cipher.toString().slice(2) },
  }
  const signing = generateEd25519KeyPair()
  const server = { serverSigningPublicKey: exportEd25519PublicKey(signing.publicKey), serverAgreementPublicKey: generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x! }
  const config = { baseUrl: "http://127.0.0.1:1/", deviceToken: "t", profileId: "profile-owner", label: "Server", ownerId: "owner" }

  /** A paired Mac with plain access on (nothing else), already shut down once: the next launch is the restart. */
  async function setup() {
    calls.decrypt = 0; calls.connection = 0; keychain.broken = false
    const directory = await mkdtemp(join(tmpdir(), "gora-executor-launch-")); directories.push(directory)
    const runtime = createTestRuntime({ profileRoot: directory, secrets }); installRuntime(runtime)
    const stateDirectory = join(runtime.host.paths.data, "mac-executor")
    await mkdir(stateDirectory, { recursive: true })
    await saveExecutorSecret(join(stateDirectory, "settings.bin"), secrets, { enabled: true })
    let gate: Promise<void> = Promise.resolve()
    const launch = async (extra: Record<string, unknown> = {}) => {
      const executor = new DesktopMacExecutor({ dataDirectory: runtime.host.paths.data, userDataDirectory: runtime.host.paths.userData, homeDirectory: runtime.host.paths.home, vaultPolicy: { cacheDirectory: join(directory, "vault-cache"), privateVolumeMountPoint: join(directory, "private-mount") }, getConnection: async () => { calls.connection++; await gate; return config }, getWindow: () => null, registerNativeSurfaces: false, ...extra })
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
    return { launch, stateDirectory, hold: (promise: Promise<void>) => { gate = promise } }
  }


class FakePower extends EventEmitter {
  idle: "active" | "idle" | "locked" | "unknown" = "active"
  seen: number[] = []
  getSystemIdleState(threshold: number) { this.seen.push(threshold); return this.idle }
}
class FakeWindow extends EventEmitter {}
const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))
const LINE = "Доступ восстановится, когда вы вернётесь к Mac"
  const strict = (power: FakePower, extra: Record<string, unknown> = {}) => ({ powerMonitor: power, platform: "darwin", screenLocked: async () => false, idlePollMs: 15, ...extra })

  it("owner active and screen unlocked: reads at launch, asks for input within 30 s", async () => {
    const { launch } = await setup(); const power = new FakePower()
    const executor = await launch(strict(power)); await executor.whenAutoRestored()
    expect(calls.decrypt).toBeGreaterThan(0)
    expect(power.seen[0]).toBe(30)
    expect(executor.getState()).toMatchObject({ enabled: true })
  })

  for (const state of ["idle", "unknown"] as const) {
    it(`${state} at launch: no read, calm line; reads once the owner is active (poll)`, async () => {
      const { launch } = await setup(); const power = new FakePower(); power.idle = state
      const executor = await launch(strict(power)); await executor.whenAutoRestored()
      expect(calls.decrypt).toBe(0)
      expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true, error: LINE })
      await settle(); expect(calls.decrypt).toBe(0)
      power.idle = "active"
      await vi.waitFor(() => expect(executor.getState()).toMatchObject({ enabled: true }))
      expect(executor.getState().error).toBeUndefined()
      const reads = calls.decrypt; await settle(); expect(calls.decrypt).toBe(reads)
    })
  }

  it("locked at launch: no read; unlock alone is not enough while idle, then active reads", async () => {
    const { launch } = await setup(); const power = new FakePower(); power.idle = "locked"
    const executor = await launch(strict(power)); await executor.whenAutoRestored()
    expect(calls.decrypt).toBe(0)
    power.idle = "idle"; power.emit("unlock-screen"); await settle()
    expect(calls.decrypt).toBe(0)
    power.idle = "active"
    await vi.waitFor(() => expect(executor.getState()).toMatchObject({ enabled: true }))
  })

  it("the ioreg probe saying locked or failing blocks the read even when the idle state is active", async () => {
    for (const screenLocked of [async () => true as boolean | undefined, async () => undefined, async () => { throw new Error("ioreg") }]) {
      const { launch } = await setup(); const power = new FakePower()
      const executor = await launch(strict(power, { screenLocked, idlePollMs: 100_000 })); await executor.whenAutoRestored()
      expect(calls.decrypt).toBe(0)
      expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true })
      await executor.shutdown()
    }
  })

  it("becomes locked between the decision and the read: no read (the re-check)", async () => {
    const { launch, stateDirectory } = await setup(); const power = new FakePower()
    let probes = 0
    const executor = await launch(strict(power, { idlePollMs: 100_000, screenLocked: async () => { if (++probes === 2) power.idle = "locked"; return false } }))
    await executor.whenAutoRestored()
    expect(probes).toBe(2)
    expect(calls.decrypt).toBe(0)
    expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true })
    await expect(stat(join(stateDirectory, "restore-attempt.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("a fresh marker: no read at launch, but it retries by itself when the owner is active; the marker goes after the read", async () => {
    const { launch, stateDirectory } = await setup()
    await writeFile(join(stateDirectory, "restore-attempt.json"), JSON.stringify({ startedAt: Date.now() - 60_000 }))
    const power = new FakePower()
    const executor = await launch(strict(power)); await executor.whenAutoRestored()
    expect(calls.decrypt).toBe(0)
    expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true })
    await vi.waitFor(() => expect(executor.getState()).toMatchObject({ enabled: true }))
    await expect(stat(join(stateDirectory, "restore-attempt.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("a marker stays when the owner leaves again before the read", async () => {
    const { launch, stateDirectory } = await setup()
    await writeFile(join(stateDirectory, "restore-attempt.json"), JSON.stringify({ startedAt: Date.now() - 60_000 }))
    const power = new FakePower(); power.idle = "idle"
    const executor = await launch(strict(power)); await settle()
    expect(calls.decrypt).toBe(0)
    await stat(join(stateDirectory, "restore-attempt.json"))
    await executor.shutdown()
  })

  it("the window gaining focus and user-did-become-active are triggers too", async () => {
    for (const trigger of ["focus", "active"] as const) {
      const { launch } = await setup(); const power = new FakePower(); power.idle = "idle"; const window = new FakeWindow()
      const executor = await launch(strict(power, { idlePollMs: 100_000, getWindow: () => window })); await executor.whenAutoRestored()
      expect(calls.decrypt).toBe(0)
      power.idle = "active"
      if (trigger === "focus") window.emit("focus"); else power.emit("user-did-become-active")
      await vi.waitFor(() => expect(executor.getState()).toMatchObject({ enabled: true }))
      expect(window.listenerCount("focus")).toBe(0)
      await executor.shutdown()
    }
  })

  it("the owner's click reads at once; nothing reads twice afterwards; the poll timer is gone", async () => {
    const { launch } = await setup(); const power = new FakePower(); power.idle = "locked"
    const handles: unknown[] = [], cleared: unknown[] = []
    const si = globalThis.setInterval, ci = globalThis.clearInterval
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => { const h = si(fn, ms); if (ms === 15) handles.push(h); return h }) as never)
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((h: never) => { cleared.push(h); ci(h) }) as never)
    try {
      const executor = await launch(strict(power)); await executor.whenAutoRestored()
      expect(calls.decrypt).toBe(0); expect(handles.length).toBe(1)
      await executor.restoreAccess()
      expect(executor.getState()).toMatchObject({ enabled: true })
      const reads = calls.decrypt
      power.idle = "active"; power.emit("unlock-screen"); power.emit("user-did-become-active"); await settle(60)
      expect(calls.decrypt).toBe(reads)
      expect(handles.every(h => cleared.includes(h))).toBe(true)
    } finally { vi.restoreAllMocks() }
  })

  it("dispose clears the poll timer and the listeners", async () => {
    const { launch } = await setup(); const power = new FakePower(); power.idle = "idle"; const window = new FakeWindow()
    const handles: unknown[] = [], cleared: unknown[] = []
    const si = globalThis.setInterval, ci = globalThis.clearInterval
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => { const h = si(fn, ms); if (ms === 15) handles.push(h); return h }) as never)
    vi.spyOn(globalThis, "clearInterval").mockImplementation(((h: never) => { cleared.push(h); ci(h) }) as never)
    try {
      const executor = await launch(strict(power, { getWindow: () => window })); await executor.whenAutoRestored()
      expect(handles.length).toBe(1)
      await executor.shutdown()
      expect(handles.every(h => cleared.includes(h))).toBe(true)
      expect(power.listenerCount("unlock-screen")).toBe(0); expect(power.listenerCount("user-did-become-active")).toBe(0); expect(window.listenerCount("focus")).toBe(0)
      power.idle = "active"; await settle(); expect(calls.decrypt).toBe(0)
    } finally { vi.restoreAllMocks() }
  })

  it("not macOS: the gate does not apply (reads at launch even when the monitor says idle)", async () => {
    const { launch } = await setup(); const power = new FakePower(); power.idle = "idle"
    const executor = await launch(strict(power, { platform: "linux" })); await executor.whenAutoRestored()
    expect(calls.decrypt).toBeGreaterThan(0)
    expect(executor.getState()).toMatchObject({ enabled: true })
  })
})
