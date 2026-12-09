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
describe("access that was on returns by itself at launch", () => {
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
    const launch = async () => {
      const executor = new DesktopMacExecutor({ dataDirectory: runtime.host.paths.data, userDataDirectory: runtime.host.paths.userData, homeDirectory: runtime.host.paths.home, vaultPolicy: { cacheDirectory: join(directory, "vault-cache"), privateVolumeMountPoint: join(directory, "private-mount") }, getConnection: async () => { calls.connection++; await gate; return config }, getWindow: () => null, registerNativeSurfaces: false })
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

  it("reads the files and connects after the launch, without any click and for a term-less «on request» access", async () => {
    const { launch } = await setup()
    const executor = await launch()
    await executor.whenAutoRestored()
    expect(calls.decrypt).toBeGreaterThan(0)
    expect(calls.connection).toBeGreaterThan(0)
    expect(executor.getState()).toMatchObject({ enabled: true, pairedServer: { profileId: "profile-owner" } })
    expect(executor.getState().standing).toBeUndefined()
    expect(executor.getState().restoreRequired).toBeUndefined()
  })

  it("is off the startup path: initialize() returns while the restore is still waiting", async () => {
    const { launch, hold } = await setup()
    let release!: () => void
    hold(new Promise<void>(resolve => { release = resolve }))
    const executor = await launch()
    // The restore is blocked on the server connection; launch itself is already done.
    expect(executor.getState().enabled).toBe(false)
    release()
    await executor.whenAutoRestored()
    expect(executor.getState().enabled).toBe(true)
  })

  it("does not read at launch when the previous launch's read never came back (a Keychain prompt nobody answered)", async () => {
    const { launch, stateDirectory } = await setup()
    await writeFile(join(stateDirectory, "restore-attempt.json"), JSON.stringify({ startedAt: Date.now() - 60_000 }))
    const executor = await launch()
    await executor.whenAutoRestored()
    expect(calls.decrypt).toBe(0)
    expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true })
    // The owner's click still restores it (the read may prompt now, with the window up).
    await executor.restoreAccess()
    expect(calls.decrypt).toBeGreaterThan(0)
    expect(executor.getState()).toMatchObject({ enabled: true })
    expect(executor.getState().restoreRequired).toBeUndefined()
  })

  it("ignores an old marker, and removes its own after a read that finished", async () => {
    const { launch, stateDirectory } = await setup()
    await writeFile(join(stateDirectory, "restore-attempt.json"), JSON.stringify({ startedAt: Date.now() - 60 * 60_000 }))
    const executor = await launch()
    await executor.whenAutoRestored()
    expect(executor.getState()).toMatchObject({ enabled: true })
    await expect(stat(join(stateDirectory, "restore-attempt.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("a read that fails does not block: it shows «Восстановить доступ» with the reason, and the owner's click retries", async () => {
    const { launch } = await setup()
    keychain.broken = true
    const executor = await launch()
    await executor.whenAutoRestored()
    expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true })
    expect(executor.getState().error).toBeTruthy()
    keychain.broken = false
    await executor.restoreAccess()
    expect(executor.getState()).toMatchObject({ enabled: true })
    expect(executor.getState().restoreRequired).toBeUndefined()
    expect(executor.getState().error).toBeUndefined()
  })

  it("a server-link change that arrives during the restore is not lost: reconnect() waits for it and connects again", async () => {
    const { launch, hold } = await setup()
    let release!: () => void
    hold(new Promise<void>(resolve => { release = resolve }))
    const executor = await launch()
    const reconnecting = executor.reconnect()
    release()
    await reconnecting; await executor.whenAutoRestored()
    expect(calls.connection).toBeGreaterThanOrEqual(2)
    expect(executor.getState().enabled).toBe(true)
  })

  it("an access that is off (or never paired) is not read at launch", async () => {
    const { launch, stateDirectory } = await setup()
    const first = await launch()
    await first.whenAutoRestored()
    await first.setEnabled(false); await first.whenPlainStateWritten()
    await first.shutdown()
    calls.decrypt = 0
    const off = await launch()
    await off.whenAutoRestored()
    expect(calls.decrypt).toBe(0)
    expect(off.getState().enabled).toBe(false)
    expect(JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"))).toMatchObject({ enabled: false })
  })
})
