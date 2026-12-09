import { createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { installRuntime } from "../../../runtime"
import { createNodeSecretStore } from "../../../runtime/node/secrets"
import type { SecretStore } from "../../../runtime/secret-store"
import { createTestRuntime, createTestSecretStore } from "../../../runtime/testing"
import {
  deriveExecutorId,
  canonicalExecutorStorePath,
  executorStorePathKey,
  ExecutorIdentityStore,
  ExecutorStoreError,
  loadExecutorSecret,
  saveExecutorSecret,
  withExecutorStoreLock,
} from "../identity"

const temporaryDirectories: string[] = []

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "gora-executor-identity-"))
  temporaryDirectories.push(directory)
  const secrets = createNodeSecretStore({ dataDir: join(directory, "secret-key") })
  const runtime = createTestRuntime({ profileRoot: directory, secrets })
  installRuntime(runtime)
  const store = new ExecutorIdentityStore()
  return { directory, secrets, runtime, store, filePath: store.filePath }
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })))
})

describe("ExecutorIdentityStore", () => {
  it("creates usable Ed25519 and X25519 keys under the installed runtime path", async () => {
    const { store, runtime } = await setup()
    const identity = await store.loadOrCreateIdentity()
    expect(store.filePath).toBe(join(runtime.host.paths.data, "mac-executor", "identity.bin"))
    expect(store.pairingFilePath).toBe(join(runtime.host.paths.data, "mac-executor", "pairing.bin"))
    expect(identity).toMatchObject({ version: 1, deviceId: expect.stringMatching(/^macexec-[A-Za-z0-9_-]{16}$/) })
    expect(identity.signingPrivateKey.type).toBe("private")
    expect(identity.signingPrivateKey.asymmetricKeyType).toBe("ed25519")
    expect(identity.agreementPrivateKey.type).toBe("private")
    expect(identity.agreementPrivateKey.asymmetricKeyType).toBe("x25519")
    expect(Buffer.from(identity.signingPublicKey, "base64url")).toHaveLength(32)
    expect(Buffer.from(identity.agreementPublicKey, "base64url")).toHaveLength(32)
    expect(createPublicKey(identity.signingPrivateKey).export({ format: "jwk" }).x).toBe(identity.signingPublicKey)
    expect(createPublicKey(identity.agreementPrivateKey).export({ format: "jwk" }).x).toBe(identity.agreementPublicKey)
    const message = Buffer.from("executor identity signing")
    expect(verify(null, message, createPublicKey(identity.signingPrivateKey), sign(null, message, identity.signingPrivateKey))).toBe(true)
  })

  it("persists encrypted PKCS8 keys with private permissions and reloads the same identity", async () => {
    const { store, secrets, filePath } = await setup()
    const identity = await store.loadOrCreateIdentity()
    const cipher = await readFile(filePath)
    const privateDer = identity.signingPrivateKey.export({ format: "der", type: "pkcs8" }).toString("base64url")
    expect(cipher.toString("utf8")).not.toContain(privateDer)
    expect(cipher.toString("utf8")).not.toContain(identity.deviceId)
    const persisted = JSON.parse(secrets.decryptString(cipher))
    expect(persisted.signingPrivateKey).toBe(privateDer)
    expect(Object.keys(persisted).sort()).toEqual([
      "agreementPrivateKey", "agreementPublicKey", "deviceId", "signingPrivateKey", "signingPublicKey", "version",
    ])
    const reloaded = await new ExecutorIdentityStore({ filePath, secrets }).loadOrCreateIdentity()
    expect(reloaded.deviceId).toBe(identity.deviceId)
    expect(reloaded.signingPrivateKey.export({ format: "der", type: "pkcs8" })).toEqual(identity.signingPrivateKey.export({ format: "der", type: "pkcs8" }))
    expect(await readFile(filePath)).toEqual(cipher)
    if (process.platform !== "win32") expect((await lstat(filePath)).mode & 0o777).toBe(0o600)
  })

  it("loadIdentity never creates files when identity is missing", async () => {
    const { store, filePath } = await setup()
    expect(await store.loadIdentity()).toBeNull()
    await expect(lstat(filePath)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("derives stable IDs from raw public key bytes with distinct prefixes", () => {
    const publicKey = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"
    expect(deriveExecutorId(publicKey)).toBe("macexec-L1eS78jMg8SqeLzW")
    expect(deriveExecutorId(publicKey, "srv-")).toBe("srv-L1eS78jMg8SqeLzW")
    for (const invalid of ["", "x", `${publicKey}=`, "A".repeat(44)]) {
      expect(() => deriveExecutorId(invalid)).toThrow(ExecutorStoreError)
    }
  })

  it("uses injected paths and secrets without crossing profiles", async () => {
    const { directory, secrets } = await setup()
    const first = new ExecutorIdentityStore({ filePath: join(directory, "one", "identity.bin"), secrets })
    const second = new ExecutorIdentityStore({ filePath: join(directory, "two", "identity.bin"), secrets })
    expect(first.pairingFilePath).toBe(join(directory, "one", "pairing.bin"))
    const [one, two] = await Promise.all([first.loadOrCreateIdentity(), second.loadOrCreateIdentity()])
    expect(one.deviceId).not.toBe(two.deviceId)
  })

  it("normalizes injected identity and pairing paths before exposing them", async () => {
    const { directory, secrets } = await setup()
    const filePath = relative(process.cwd(), join(directory, "identity.bin"))
    const pairingFilePath = relative(process.cwd(), join(directory, "pairing.bin"))
    const store = new ExecutorIdentityStore({ filePath, pairingFilePath, secrets })
    expect(store.filePath).toBe(join(directory, "identity.bin"))
    expect(store.pairingFilePath).toBe(join(directory, "pairing.bin"))
    expect((await store.loadOrCreateIdentity()).deviceId).toMatch(/^macexec-/)
    expect(await lstat(join(directory, "identity.bin"))).toBeDefined()
  })

  it("rejects identity and pairing aliases before any file can be overwritten", async () => {
    const { directory, secrets } = await setup()
    const filePath = join(directory, "identity.bin")
    for (const pairingFilePath of [filePath, relative(process.cwd(), filePath)]) {
      expect(() => new ExecutorIdentityStore({ filePath, pairingFilePath, secrets })).toThrow(expect.objectContaining({ code: "INVALID_STATE" }))
    }
    expect(() => new ExecutorIdentityStore({ filePath: join(directory, "pairing.bin"), secrets })).toThrow(expect.objectContaining({ code: "INVALID_STATE" }))
    await expect(lstat(filePath)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("serializes identity generation across symlinked parents before directories exist", async () => {
    const { directory, secrets } = await setup()
    const realDirectory = join(directory, "real")
    const aliasDirectory = join(directory, "alias")
    await mkdir(realDirectory)
    await symlink(realDirectory, aliasDirectory, "dir")
    const filePath = join(realDirectory, "new", "nested", "identity.bin")
    const aliasPath = join(aliasDirectory, "new", "nested", "identity.bin")
    const identities = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      new ExecutorIdentityStore({ filePath: index % 2 ? aliasPath : filePath, secrets }).loadOrCreateIdentity(),
    ))
    expect(new Set(identities.map((identity) => identity.deviceId)).size).toBe(1)
    expect((await new ExecutorIdentityStore({ filePath, secrets }).loadIdentity())?.deviceId).toBe(identities[0].deviceId)
    expect(canonicalExecutorStorePath(filePath)).toBe(canonicalExecutorStorePath(aliasPath))
  })

  it("rejects identity and pairing paths that alias through symlinked parents", async () => {
    const { directory, secrets } = await setup()
    const realDirectory = join(directory, "real")
    const aliasDirectory = join(directory, "alias")
    await mkdir(realDirectory)
    await symlink(realDirectory, aliasDirectory, "dir")
    expect(() => new ExecutorIdentityStore({
      filePath: join(realDirectory, "new", "identity.bin"),
      pairingFilePath: join(aliasDirectory, "new", "identity.bin"),
      secrets,
    })).toThrow(expect.objectContaining({ code: "INVALID_STATE" }))
  })

  it("rejects an identity leaf symlink instead of reading or replacing its target", async () => {
    const { directory, store, secrets } = await setup()
    const original = await store.loadOrCreateIdentity()
    const originalBytes = await readFile(store.filePath)
    const filePath = join(directory, "identity-link.bin")
    await symlink(store.filePath, filePath)
    expect(() => new ExecutorIdentityStore({ filePath, secrets })).toThrow(expect.objectContaining({ code: "INVALID_STATE" }))
    expect(() => canonicalExecutorStorePath(filePath)).toThrow(expect.objectContaining({ code: "INVALID_STATE" }))
    expect(await readFile(store.filePath)).toEqual(originalBytes)
    expect((await store.loadIdentity())?.deviceId).toBe(original.deviceId)
  })

  it("uses conservative case and Unicode comparison keys for missing store paths", async () => {
    const { directory, secrets } = await setup()
    const lower = join(directory, "missing", "café", "identity.bin")
    const upper = join(directory, "MISSING", "CAFE\u0301", "IDENTITY.BIN")
    expect(executorStorePathKey(lower)).toBe(executorStorePathKey(upper))
    expect(() => new ExecutorIdentityStore({ filePath: lower, pairingFilePath: upper, secrets })).toThrow(expect.objectContaining({ code: "INVALID_STATE" }))
  })

  it("serializes case-only first-use aliases on a case-insensitive filesystem", async (context) => {
    const { directory, secrets } = await setup()
    await writeFile(join(directory, "CASE-PROBE"), "probe")
    try {
      await lstat(join(directory, "case-probe"))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      context.skip()
      return
    }
    const filePath = join(directory, "new", "identity.bin")
    const aliasPath = join(directory, "NEW", "IDENTITY.BIN")
    const identities = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      new ExecutorIdentityStore({ filePath: index % 2 ? aliasPath : filePath, secrets }).loadOrCreateIdentity(),
    ))
    expect(new Set(identities.map((identity) => identity.deviceId)).size).toBe(1)
    expect((await new ExecutorIdentityStore({ filePath, secrets }).loadIdentity())?.deviceId).toBe(identities[0].deviceId)
  })

  it.each(["unprotected", "unavailable", "throwing"])("fails closed for %s secret storage", async (kind) => {
    const { filePath } = await setup()
    const base = createTestSecretStore({ protected: kind !== "unprotected" })
    const secrets: SecretStore = {
      ...base,
      isAvailable: () => kind !== "unavailable",
      ...(kind === "throwing" ? { isProtected: () => { throw new Error("PRIVATE_SECRET") } } : {}),
    }
    const store = new ExecutorIdentityStore({ filePath, secrets })
    await expect(store.loadOrCreateIdentity()).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" })
    await expect(store.loadIdentity()).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" })
    await expect(lstat(filePath)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("does not replace corrupt or undecryptable ciphertext", async () => {
    const { store, filePath } = await setup()
    await mkdir(join(filePath, ".."), { recursive: true })
    const original = Buffer.from("PRIVATE_UNDECRYPTABLE_STATE")
    await writeFile(filePath, original)
    await expect(store.loadOrCreateIdentity()).rejects.toMatchObject({ code: "DECRYPT_FAILED" })
    expect(await readFile(filePath)).toEqual(original)
  })

  it("rejects malformed identity records without replacing the original", async () => {
    const { store, secrets, filePath } = await setup()
    await store.loadOrCreateIdentity()
    const valid = JSON.parse(secrets.decryptString(await readFile(filePath)))
    const otherSigning = generateKeyPairSync("ed25519")
    const otherAgreement = generateKeyPairSync("x25519")
    const cases = [
      null, [], { ...valid, version: 2 }, { ...valid, extra: "forbidden" },
      { ...valid, deviceId: "macexec-forged" },
      { ...valid, signingPublicKey: `${valid.signingPublicKey}=` },
      { ...valid, agreementPublicKey: "A".repeat(43) },
      { ...valid, signingPrivateKey: "invalid" },
      { ...valid, signingPrivateKey: otherSigning.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url") },
      { ...valid, agreementPrivateKey: otherAgreement.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url") },
      { ...valid, signingPrivateKey: Buffer.concat([Buffer.from(valid.signingPrivateKey, "base64url"), Buffer.from([0])]).toString("base64url") },
      { ...valid, signingPrivateKey: valid.agreementPrivateKey, agreementPrivateKey: valid.signingPrivateKey },
    ]
    for (const value of cases) {
      await writeFile(filePath, secrets.encryptString(JSON.stringify(value)))
      const original = await readFile(filePath)
      await expect(store.loadOrCreateIdentity()).rejects.toMatchObject({ code: "INVALID_STATE" })
      expect(await readFile(filePath)).toEqual(original)
    }
  })

  it.each(["valid-looking", "corrupt"])("never regenerates a lost identity with %s pairing bytes", async (kind) => {
    const { store, filePath } = await setup()
    await mkdir(join(filePath, ".."), { recursive: true })
    await writeFile(store.pairingFilePath, kind === "corrupt" ? "corrupt" : JSON.stringify({ version: 1 }))
    await expect(store.loadOrCreateIdentity()).rejects.toMatchObject({ code: "IDENTITY_MISSING" })
    await expect(lstat(filePath)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("honors an explicit pairing path when preventing generation", async () => {
    const { directory, secrets } = await setup()
    const filePath = join(directory, "custom-identity.bin")
    const pairingFilePath = join(directory, "elsewhere-pairing.bin")
    await writeFile(pairingFilePath, "corrupt")
    await expect(new ExecutorIdentityStore({ filePath, pairingFilePath, secrets }).loadOrCreateIdentity()).rejects.toMatchObject({ code: "IDENTITY_MISSING" })
  })

  it("serializes first-use generation across store instances", async () => {
    const { filePath, secrets } = await setup()
    const identities = await Promise.all(Array.from({ length: 24 }, () => new ExecutorIdentityStore({ filePath, secrets }).loadOrCreateIdentity()))
    expect(new Set(identities.map((identity) => identity.deviceId)).size).toBe(1)
    expect((await new ExecutorIdentityStore({ filePath, secrets }).loadIdentity())?.deviceId).toBe(identities[0].deviceId)
  })

  it("requires pairing removal before wiping identity and can generate fresh keys afterward", async () => {
    const { store, filePath } = await setup()
    const first = await store.loadOrCreateIdentity()
    const original = await readFile(filePath)
    await writeFile(store.pairingFilePath, "pairing bytes")
    await expect(store.wipe()).rejects.toMatchObject({ code: "INVALID_STATE" })
    expect(await readFile(filePath)).toEqual(original)
    expect(await readFile(store.pairingFilePath, "utf8")).toBe("pairing bytes")
    await rm(store.pairingFilePath)
    await store.wipe()
    await store.wipe()
    expect(await store.loadIdentity()).toBeNull()
    expect((await store.loadOrCreateIdentity()).deviceId).not.toBe(first.deviceId)
  })

  it("reports IO failures without leaking file content or raw dependency errors", async () => {
    const { store, filePath } = await setup()
    await mkdir(filePath, { recursive: true })
    await expect(store.loadOrCreateIdentity()).rejects.toMatchObject({ code: "IO_FAILED" })
    await expect(store.wipe()).rejects.toMatchObject({ code: "IO_FAILED" })
  })
})

describe("executor secret helpers", () => {
  it("round trips through protected storage and reports missing values", async () => {
    const { directory, secrets } = await setup()
    const filePath = join(directory, "private", "secret.bin")
    expect(await loadExecutorSecret(filePath, secrets)).toBeNull()
    await saveExecutorSecret(filePath, secrets, { value: "PRIVATE_VALUE" })
    expect(await loadExecutorSecret(filePath, secrets)).toEqual({ value: "PRIVATE_VALUE" })
    expect((await readFile(filePath)).toString("utf8")).not.toContain("PRIVATE_VALUE")
  })

  it("sanitizes protection, decrypt, and IO errors", async () => {
    const { directory, secrets } = await setup()
    const filePath = join(directory, "secret.bin")
    await saveExecutorSecret(filePath, secrets, { value: 1 })
    const failing = { ...secrets, decryptString: () => { throw new Error("PRIVATE_SECRET") } }
    const error = await loadExecutorSecret(filePath, failing).catch((failure) => failure)
    expect(error).toBeInstanceOf(ExecutorStoreError)
    if (!(error instanceof ExecutorStoreError)) throw new Error("Expected a typed executor store error")
    expect(error.code).toBe("DECRYPT_FAILED")
    expect(String(error)).not.toContain("PRIVATE_SECRET")
    expect(error.cause).toBeUndefined()
    await expect(saveExecutorSecret(filePath, createTestSecretStore(), {})).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" })
    await mkdir(join(directory, "a-directory"))
    await expect(saveExecutorSecret(join(directory, "a-directory"), secrets, {})).rejects.toMatchObject({ code: "IO_FAILED" })
  })

  it("serializes equivalent resolved paths and releases the lock after failures", async () => {
    const { directory } = await setup()
    const filePath = join(directory, "identity.bin")
    const events: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const first = withExecutorStoreLock(filePath, async () => {
      events.push("first-start")
      await gate
      events.push("first-end")
      throw new Error("operation failed")
    })
    const firstResult = first.catch(() => undefined)
    const second = withExecutorStoreLock(join(directory, "unused", "..", "identity.bin"), async () => { events.push("second") })
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).toEqual(["first-start"])
    release()
    await Promise.all([firstResult, second])
    expect(events).toEqual(["first-start", "first-end", "second"])
    await expect(withExecutorStoreLock(filePath, async () => "recovered")).resolves.toBe("recovered")
  })
})
