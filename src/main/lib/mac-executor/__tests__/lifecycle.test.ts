import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ExecutorIndicator } from "../indicator"
import { ExecutorLocalAuthority } from "../local-authority"
import { GrantStore } from "../grant-store"
import { generateEd25519KeyPair, signRecord } from "../../../../shared/executor-protocol"
import { installRuntime } from "../../../runtime"
import type { SecretStore } from "../../../runtime/secret-store"
import { createTestRuntime } from "../../../runtime/testing"
import { DesktopMacExecutor } from "../lifecycle"
import { loadExecutorSecret, saveExecutorSecret } from "../identity"

/** A lock file of the services registry may still be around while the state folder is listed; it is not protected state. */
const notLock = (name: string) => !name.endsWith(".lock")

describe("local executor Stop authority", () => {
  it("revokes and stops owned work without a server roundtrip, and tray uses the same action", async () => {
    const now = Date.now(), keys = generateEd25519KeyPair(), grants = new GrantStore({ autoStartTimers: false })
    const token = Buffer.alloc(16, 1).toString("base64url")
    const grant = signRecord({ version: 1, kind: "grant", grantId: `grt-${token}`, requestId: `req-${token}`, requestHash: Buffer.alloc(32).toString("base64url"), serverId: "srv", profileId: "profile", deviceId: "macexec", ownerId: "owner", taskId: "task", runId: "run", chatId: "chat", lineageRoot: ["run", "agent"], scopes: ["ui.browser"], approvalId: `apr-${token}`, approvalKind: "in-app", issuedAt: now, deadlineAt: now + 900000, durationMs: 900000, endsWithTask: true, nonce: token }, keys.privateKey, "macexec") as any
    grants.approve(grant, token); const stopped = vi.fn(); grants.registerOwnedWork(grant.grantId, { id: "browser", kind: "browser-session", stop: stopped })
    const local = new ExecutorLocalAuthority(grants), menu: any[] = []
    const indicator = new ExecutorIndicator({ update: (_label, entries) => menu.push(...entries), dispose() {} }, id => local.stop(id))
    indicator.update({ enabled: true, connection: "reconnecting", grants: local.grants(), requests: [], handoffs: [] })
    menu.find(e => e.label?.startsWith("Для задачи")).submenu.find((e: any) => e.label === "Выключить").click()
    expect(grants.getStatus(grant.grantId)).toMatchObject({ ok: false, code: "GRANT_REVOKED" }); await grants.whenIdle()
    expect(stopped).toHaveBeenCalledOnce(); grants.close()
  })
  it("keeps vault blocked after Stop until broad owned work has actually stopped", async () => {
    const now = Date.now(), keys = generateEd25519KeyPair(), grants = new GrantStore({ autoStartTimers: false }), token = Buffer.alloc(16, 2).toString("base64url")
    const grant = signRecord({ version: 1, kind: "grant", grantId: `grt-${token}`, requestId: `req-${token}`, requestHash: Buffer.alloc(32).toString("base64url"), serverId: "srv", profileId: "profile", deviceId: "macexec", ownerId: "owner", taskId: "task", runId: "run", chatId: "chat", lineageRoot: ["run", "agent"], scopes: ["terminal"], approvalId: `apr-${token}`, approvalKind: "in-app+native", issuedAt: now, deadlineAt: now + 900000, durationMs: 900000, endsWithTask: true, nonce: token }, keys.privateKey, "macexec") as any
    grants.approve(grant, token); let complete!: () => void
    grants.registerOwnedWork(grant.grantId, { id: "terminal", kind: "process-group", stop: () => new Promise<void>(resolve => { complete = resolve }) })
    grants.revoke(grant.grantId)
    expect(grants.broadControlQuiescent()).toBe(false)
    complete(); await grants.whenIdle(); expect(grants.broadControlQuiescent()).toBe(true)
    grants.close()
  })
  it("restores unresolved cleanup as a vault barrier without restoring a grant", async () => {
    let records: any[] = [{ grantId: "prior-grant", workId: "install-native:prior-command", pending: true }]
    const grants = new GrantStore({ autoStartTimers: false, cleanup: { load: () => records, save: value => { records = [...value] } } })
    expect(grants.snapshots()).toEqual([])
    expect(grants.broadControlQuiescent()).toBe(false)
    expect(grants.unresolvedCleanup()).toEqual([{ grantId: "prior-grant", workId: "install-native:prior-command", pending: false }])
    grants.confirmOwnedWorkQuiescent("prior-grant", "install-native:prior-command"); await grants.whenIdle()
    expect(grants.broadControlQuiescent()).toBe(true); expect(records).toEqual([])
    grants.close()
  })
})

describe("Mac executor startup with optional protected state", () => {
  const fixtures: Array<{ directory: string; executor: DesktopMacExecutor }> = []

  afterEach(async () => {
    for (const { directory, executor } of fixtures.splice(0)) {
      await executor.shutdown()
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  })

  async function fixture(protection: "throw" | "unavailable" | "decrypt-fails") {
    const calls = { available: 0, protected: 0, encrypt: 0, decrypt: 0 }
    const secrets: SecretStore = {
      backend: "electron-safe-storage",
      isAvailable() { calls.available++; if (protection === "throw") throw new Error("synthetic unavailable backend"); return protection !== "unavailable" },
      isProtected() { calls.protected++; if (protection === "throw") throw new Error("synthetic unavailable backend"); return true },
      encryptString() { calls.encrypt++; throw new Error("startup must not save protected state") },
      decryptString() { calls.decrypt++; throw new Error("synthetic ciphertext cannot be decrypted") },
    }
    const directory = await mkdtemp(join(tmpdir(), "gora-empty-executor-"))
    const runtime = createTestRuntime({ profileRoot: directory, secrets })
    installRuntime(runtime)
    const executor = new DesktopMacExecutor({
      dataDirectory: runtime.host.paths.data,
      userDataDirectory: runtime.host.paths.userData,
      homeDirectory: runtime.host.paths.home,
      vaultPolicy: { cacheDirectory: join(directory, "vault-cache"), privateVolumeMountPoint: join(directory, "private-mount") },
      getConnection: async () => null,
      getWindow: () => null,
      registerNativeSurfaces: false,
    })
    fixtures.push({ directory, executor })
    return { executor, calls, stateDirectory: join(runtime.host.paths.data, "mac-executor") }
  }

  // Mutating the missing-state branch back to unconditional protected loads
  // prompts/probes an unavailable backend even though nothing needs decryption.
  it("keeps an empty unconfigured executor disabled without touching protected storage", async () => {
    const { executor, calls, stateDirectory } = await fixture("throw")
    await executor.initialize()
    expect(calls).toEqual({ available: 0, protected: 0, encrypt: 0, decrypt: 0 })
    expect(executor.getState()).toMatchObject({ enabled: false, connection: "stopped", grants: [], requests: [], handoffs: [] })
    expect(executor.getState().pairedServer).toBeUndefined()
    expect(executor.getState().deviceId).toBeUndefined()
    expect(executor.getState().error).toBeUndefined()
    expect((await readdir(stateDirectory)).filter(notLock)).toEqual(["staging"])
  })

  for (const name of ["settings.bin", "pairing.bin", "identity.bin"] as const) {
    for (const protection of ["unavailable", "decrypt-fails"] as const) {
      // Skipping an existing protected file would hide an unavailable or
      // corrupt saved configuration and fail to preserve its disabled/error state.
      it(`preserves and refuses existing ${name} when protection is ${protection}`, async () => {
        const { executor, calls, stateDirectory } = await fixture(protection)
        await mkdir(stateDirectory, { recursive: true })
        const path = join(stateDirectory, name), ciphertext = Buffer.from("synthetic-saved-ciphertext")
        await writeFile(path, ciphertext, { mode: 0o600 })
        await executor.initialize()
        // Launch decrypts nothing and does not even probe the backend; only the owner's action reads the files.
        expect(calls).toEqual({ available: 0, protected: 0, encrypt: 0, decrypt: 0 })
        await executor.restoreAccess()
        expect(calls.available).toBeGreaterThan(0)
        expect(calls.encrypt).toBe(0)
        if (protection === "decrypt-fails") {
          expect(calls.protected).toBeGreaterThan(0)
          expect(calls.decrypt).toBeGreaterThan(0)
        } else expect(calls.decrypt).toBe(0)
        expect(executor.getState()).toMatchObject({ enabled: false, connection: "stopped" })
        expect(executor.getState().pairedServer).toBeUndefined()
        expect(executor.getState().error).toBe(name === "settings.bin"
          ? "Защищённое хранилище настроек недоступно. Доступ к Mac выключен."
          : "Не удалось прочитать сопряжение с сервером. Доступ к Mac выключен.")
        expect(await readFile(path)).toEqual(ciphertext)
        expect((await readdir(stateDirectory)).filter(notLock).sort()).toEqual([name, "staging"].sort())
      })
    }
  }
})

describe("standing mode is bound to the pairing the owner confirmed it for", () => {
  const directories: string[] = [], executors: DesktopMacExecutor[] = []
  afterEach(async () => {
    for (const executor of executors.splice(0)) await executor.shutdown()
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const secrets: SecretStore = {
    backend: "electron-safe-storage", isAvailable: () => true, isProtected: () => true,
    encryptString: plain => Buffer.from(`t:${plain}`), decryptString: cipher => cipher.toString().slice(2),
  }
  async function start(standing: Record<string, unknown>) {
    const directory = await mkdtemp(join(tmpdir(), "gora-standing-binding-")); directories.push(directory)
    const runtime = createTestRuntime({ profileRoot: directory, secrets }); installRuntime(runtime)
    const stateDirectory = join(runtime.host.paths.data, "mac-executor"), settings = join(stateDirectory, "settings.bin")
    await mkdir(stateDirectory, { recursive: true })
    await saveExecutorSecret(settings, secrets, { enabled: true, standing })
    const executor = new DesktopMacExecutor({ dataDirectory: runtime.host.paths.data, userDataDirectory: runtime.host.paths.userData, homeDirectory: runtime.host.paths.home, vaultPolicy: { cacheDirectory: join(directory, "vault-cache"), privateVolumeMountPoint: join(directory, "private-mount") }, getConnection: async () => null, getWindow: () => null, registerNativeSurfaces: false, secrets })
    executors.push(executor)
    await executor.initialize()
    await executor.restoreAccess()
    return { executor, settings }
  }
  const base = { scopes: ["terminal"], duration: "until-off", startedAt: Date.now(), deadlineAt: null }

  it("drops saved standing mode when that pairing is gone (unpaired or another server), keeping access itself on", async () => {
    const { executor, settings } = await start({ ...base, serverId: "srv-old", profileId: "profile", fingerprint: "fp-old" })
    expect(executor.getState()).toMatchObject({ enabled: true })
    expect(executor.getState().standing).toBeUndefined()
    expect(await loadExecutorSecret(settings, secrets)).toEqual({ enabled: true })
  })

  it("an older record without the pairing binding never restores standing mode", async () => {
    const { executor, settings } = await start(base)
    expect(executor.getState()).toMatchObject({ enabled: true })
    expect(executor.getState().standing).toBeUndefined()
    expect(await loadExecutorSecret(settings, secrets)).toEqual({ enabled: true })
  })

  it("«Стоп» from another device shows its message at once; switch-off with nothing on is harmless", async () => {
    const { executor } = await start(base)
    const stopped = executor.ownerStop(), off = executor.setStanding(null)
    expect(executor.getState().standing).toBeUndefined()
    expect(executor.getState().error).toBe("Доступ остановлен с другого устройства.")
    await Promise.all([stopped, off])
  })
})

describe("launch never reads the protected files (no Keychain prompt blocks the app)", () => {
  const directories: string[] = [], executors: DesktopMacExecutor[] = []
  afterEach(async () => {
    for (const executor of executors.splice(0)) await executor.shutdown()
    for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  // Every safeStorage entry point counts: on macOS any of them can raise the Keychain dialog.
  const calls = { available: 0, protected: 0, encrypt: 0, decrypt: 0 }
  const total = () => calls.available + calls.protected + calls.encrypt + calls.decrypt
  const reset = () => { calls.available = calls.protected = calls.encrypt = calls.decrypt = 0 }
  const secrets: SecretStore = {
    backend: "electron-safe-storage", isAvailable: () => { calls.available++; return true }, isProtected: () => { calls.protected++; return true },
    encryptString: plain => { calls.encrypt++; return Buffer.from(`t:${plain}`) }, decryptString: cipher => { calls.decrypt++; return cipher.toString().slice(2) },
  }
  async function profile(settings: Record<string, unknown> | null) {
    const directory = await mkdtemp(join(tmpdir(), "gora-executor-plain-")); directories.push(directory)
    const runtime = createTestRuntime({ profileRoot: directory, secrets }); installRuntime(runtime)
    const stateDirectory = join(runtime.host.paths.data, "mac-executor")
    await mkdir(stateDirectory, { recursive: true })
    if (settings) await saveExecutorSecret(join(stateDirectory, "settings.bin"), secrets, settings)
    const launch = async () => {
      const executor = new DesktopMacExecutor({ dataDirectory: runtime.host.paths.data, userDataDirectory: runtime.host.paths.userData, homeDirectory: runtime.host.paths.home, vaultPolicy: { cacheDirectory: join(directory, "vault-cache"), privateVolumeMountPoint: join(directory, "private-mount") }, getConnection: async () => null, getWindow: () => null, registerNativeSurfaces: false })
      executors.push(executor)
      await executor.initialize()
      await executor.whenPlainStateWritten()
      return executor
    }
    return { launch, stateDirectory }
  }
  const savedStanding = { scopes: ["terminal"], duration: "until-off", startedAt: Date.now(), deadlineAt: null, serverId: "srv", profileId: "profile", fingerprint: "fp" }

  for (const [name, settings] of [["access off", { enabled: false }], ["access on", { enabled: true }], ["access on with standing mode", { enabled: true, standing: savedStanding }]] as const) {
    it(`a profile with an existing settings.bin (${name}) and no state file makes zero safeStorage calls at launch and on connection changes`, async () => {
      const { launch, stateDirectory } = await profile(settings)
      reset()
      const executor = await launch()
      for (let i = 0; i < 3; i++) await executor.reconnect()
      await executor.checkPermissions().catch(() => {})
      expect(total()).toBe(0)
      // Old file, no state file: off until the owner touches the feature.
      expect(executor.getState()).toMatchObject({ enabled: false, connection: "stopped" })
      expect(executor.getState().standing).toBeUndefined()
      expect(executor.getState().restoreRequired).toBeUndefined()
      expect((await readdir(stateDirectory)).filter(notLock).sort()).toEqual(["settings.bin", "staging"])
    })
  }

  it("turning access on reads settings.bin once, restores what was saved, and leaves a plain state file with no secrets", async () => {
    const { launch, stateDirectory } = await profile({ enabled: false })
    const executor = await launch()
    reset()
    await executor.setEnabled(true)
    expect(calls.decrypt).toBe(1)
    expect(executor.getState()).toMatchObject({ enabled: true })
    await executor.setEnabled(false); await executor.setEnabled(true)
    expect(calls.decrypt).toBe(1)
    await executor.whenPlainStateWritten()
    const plain = JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"))
    expect(plain).toMatchObject({ version: 1, enabled: true, standing: false, paired: null })
    expect(JSON.stringify(plain)).not.toMatch(/token|key|secret/i)
  })

  it("an old settings.bin that said on is applied (and connected) when the owner turns access on", async () => {
    const { launch } = await profile({ enabled: true, standing: savedStanding })
    const executor = await launch()
    reset()
    await executor.restoreAccess()
    expect(calls.decrypt).toBe(1)
    expect(executor.getState()).toMatchObject({ enabled: true })
  })

  it("after the first action the next launch shows access on as «restore» and still reads nothing", async () => {
    const { launch, stateDirectory } = await profile({ enabled: true })
    const first = await launch()
    await first.restoreAccess(); await first.whenPlainStateWritten(); await first.shutdown()
    reset()
    const second = await launch()
    for (let i = 0; i < 3; i++) await second.reconnect()
    expect(total()).toBe(0)
    expect(second.getState()).toMatchObject({ enabled: false, connection: "stopped", restoreRequired: true })
    // The click reads the files once and brings access back.
    await second.restoreAccess()
    expect(calls.decrypt).toBe(1)
    expect(second.getState()).toMatchObject({ enabled: true })
    expect(second.getState().restoreRequired).toBeUndefined()
    expect((await readdir(stateDirectory)).filter(notLock)).toContain("state.json")
  })

  it("access that was off launches off with nothing to restore and reads nothing", async () => {
    const { launch } = await profile({ enabled: false })
    const first = await launch()
    await first.restoreAccess(); await first.whenPlainStateWritten(); await first.shutdown()
    reset()
    const second = await launch()
    await second.reconnect()
    expect(total()).toBe(0)
    expect(second.getState()).toMatchObject({ enabled: false })
    expect(second.getState().restoreRequired).toBeUndefined()
  })

  it("switching access off while the files are unread reads nothing and makes the old file read as off", async () => {
    const { launch, stateDirectory } = await profile({ enabled: true })
    const first = await launch()
    await first.restoreAccess(); await first.whenPlainStateWritten(); await first.shutdown()
    reset()
    const second = await launch()
    expect(second.getState().restoreRequired).toBe(true)
    await second.setEnabled(false)
    await second.whenPlainStateWritten()
    expect(total()).toBe(0)
    expect(second.getState()).toMatchObject({ enabled: false })
    expect(second.getState().restoreRequired).toBeUndefined()
    expect((await readdir(stateDirectory)).filter(notLock)).not.toContain("settings.bin")
    await second.shutdown()
    const third = await launch()
    expect(total()).toBe(0)
    expect(third.getState().restoreRequired).toBeUndefined()
  })

  it("switching off from a legacy profile (no state file) removes settings.bin without reading it", async () => {
    const { launch, stateDirectory } = await profile({ enabled: true })
    const executor = await launch()
    reset()
    await executor.setEnabled(false)
    expect(total()).toBe(0)
    expect((await readdir(stateDirectory)).filter(notLock)).not.toContain("settings.bin")
  })

  it("never trusts a state file older than the protected files: a changed settings.bin is not shown as on", async () => {
    const { launch, stateDirectory } = await profile({ enabled: false })
    const first = await launch()
    await first.restoreAccess(); await first.whenPlainStateWritten(); await first.shutdown()
    await saveExecutorSecret(join(stateDirectory, "settings.bin"), secrets, { enabled: true })
    reset()
    const executor = await launch()
    expect(total()).toBe(0)
    expect(executor.getState()).toMatchObject({ enabled: false })
    expect(executor.getState().restoreRequired).toBeUndefined()
  })

  it("a forged state file saying on only offers «restore»: it grants nothing without the encrypted settings", async () => {
    const { launch, stateDirectory } = await profile({ enabled: false })
    const first = await launch()
    await first.restoreAccess(); await first.whenPlainStateWritten(); await first.shutdown()
    const path = join(stateDirectory, "state.json"), forged = { ...JSON.parse(await readFile(path, "utf8")), enabled: true, standing: true }
    await writeFile(path, JSON.stringify(forged))
    reset()
    const executor = await launch()
    expect(total()).toBe(0)
    expect(executor.getState()).toMatchObject({ enabled: false, restoreRequired: true })
    expect(executor.getState().standing).toBeUndefined()
    await executor.restoreAccess()
    expect(executor.getState()).toMatchObject({ enabled: false })
    expect(executor.getState().standing).toBeUndefined()
  })

  it("an unparsable state file is ignored and the old state-hint.json is cleaned up on the next write", async () => {
    const { launch, stateDirectory } = await profile({ enabled: false })
    await writeFile(join(stateDirectory, "state.json"), "not json")
    await writeFile(join(stateDirectory, "state-hint.json"), "{}")
    reset()
    const executor = await launch()
    expect(total()).toBe(0)
    expect(executor.getState()).toMatchObject({ enabled: false })
    await executor.restoreAccess(); await executor.whenPlainStateWritten()
    expect((await readdir(stateDirectory)).filter(notLock)).not.toContain("state-hint.json")
    expect(JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"))).toMatchObject({ version: 1, enabled: false })
  })

  it("a fresh profile with nothing saved makes zero calls and writes no state file", async () => {
    const { launch, stateDirectory } = await profile(null)
    reset()
    const executor = await launch()
    await executor.reconnect()
    expect(total()).toBe(0)
    expect((await readdir(stateDirectory)).filter(notLock)).toEqual(["staging"])
  })
})
