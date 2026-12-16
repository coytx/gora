import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString(),
  },
}))

import type { SafeStorageLike } from "../safe-storage"
import { ProviderCredentialService } from "../provider-credentials"

const temporaryDirectories: string[] = []

class FakeSafeStorage implements SafeStorageLike {
  isEncryptionAvailable(): boolean {
    return true
  }

  encryptString(value: string): Buffer {
    return Buffer.from(Buffer.from(value).toString("base64"))
  }

  decryptString(value: Buffer): string {
    return Buffer.from(value.toString(), "base64").toString()
  }
}

async function createService() {
  const directory = await mkdtemp(join(tmpdir(), "gora-provider-credentials-"))
  temporaryDirectories.push(directory)
  const filePath = join(directory, "provider-credentials.bin")
  return {
    filePath,
    service: new ProviderCredentialService({
      filePath,
      safeStorage: new FakeSafeStorage(),
    }),
  }
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  )
})

describe("provider credential storage", () => {
  it("round-trips provider keys without plaintext on disk", async () => {
    const { filePath, service } = await createService()
    await service.setCursorApiKey("cursor-secret-value")
    await service.setCodexApiKey("sk-codex-secret-value")

    const disk = (await readFile(filePath)).toString()
    expect(disk).not.toContain("cursor-secret-value")
    expect(disk).not.toContain("sk-codex-secret-value")
    await expect(service.getSecrets()).resolves.toEqual({
      cursorApiKey: "cursor-secret-value",
      codexApiKey: "sk-codex-secret-value",
    })
  })

  it("keeps the Hugging Face token encrypted, trims it and clears it with an empty value", async () => {
    const { service, filePath } = await createService()
    await service.setHuggingFaceToken("  hf_abcdefghijkl  ")
    expect((await service.getSecrets()).huggingface).toBe("hf_abcdefghijkl")
    expect((await readFile(filePath)).toString()).not.toContain("hf_abcdefghijkl")
    await service.setStudioKey("openrouter", "sk-or-1")
    expect((await service.getSecrets()).huggingface).toBe("hf_abcdefghijkl")
    await service.setHuggingFaceToken("")
    expect((await service.getSecrets()).huggingface).toBeUndefined()
    expect((await service.getSecrets()).studio?.openrouter).toBe("sk-or-1")
  })

  it("notifies subscribers immediately after key add and removal", async () => {
    const { service } = await createService()
    const revisions: number[] = []
    const unsubscribe = service.subscribe((revision) => revisions.push(revision))

    await service.setCursorApiKey("cursor-secret-value")
    await service.clearCursorApiKey()
    unsubscribe()

    expect(revisions).toEqual([1, 2])
    await expect(service.getSecrets()).resolves.toEqual({})
  })

  it("does not throw when an existing credential blob cannot be unlocked", async () => {
    const directory = await mkdtemp(join(tmpdir(), "gora-provider-credentials-"))
    temporaryDirectories.push(directory)
    const filePath = join(directory, "provider-credentials.bin")
    await writeFile(filePath, Buffer.from("unreadable-blob"))
    const service = new ProviderCredentialService({
      filePath,
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value: string) => Buffer.from(value),
        decryptString: () => {
          throw new Error("keychain identity changed")
        },
      },
    })

    await expect(service.getSecrets()).resolves.toEqual({})
  })

  it("migrates legacy renderer secrets without overwriting secure values", async () => {
    const { service } = await createService()
    await service.setCursorApiKey("secure-cursor-value")

    await expect(
      service.migrateLegacy({
        cursorApiKey: "legacy-cursor-value",
        codexApiKey: "sk-legacy-codex-value",
      }),
    ).resolves.toBe(true)
    await expect(service.getSecrets()).resolves.toEqual({
      cursorApiKey: "secure-cursor-value",
      codexApiKey: "sk-legacy-codex-value",
    })
  })

  it("stores a Kimi key with defaults, keeps it on model edits, and exposes it synchronously", async () => {
    const { filePath, service } = await createService()
    const revisions: number[] = []
    service.subscribe((revision) => revisions.push(revision))
    await service.setKimiApiKey({ apiKey: "sk-kimi-secret" })
    expect(service.peekSecrets().kimi).toEqual({
      apiKey: "sk-kimi-secret",
      model: "kimi-k2-turbo-preview",
      baseUrl: "https://api.moonshot.ai/v1",
    })
    await service.setKimiApiKey({ model: "kimi-k2-0905-preview" })
    expect((await service.getSecrets()).kimi?.apiKey).toBe("sk-kimi-secret")
    expect((await service.getSecrets()).kimi?.model).toBe("kimi-k2-0905-preview")
    expect(await readFile(filePath, "utf8")).not.toContain("sk-kimi-secret")
    await expect(service.setKimiApiKey({ baseUrl: "ftp://x" })).rejects.toThrow("http")
    await service.clearKimiApiKey()
    expect(service.peekSecrets().kimi).toBeUndefined()
    service.notifyExternalChange()
    expect(revisions.length).toBe(4)
  })
})

it("stores multiple compatible providers encrypted, preserving keys and legacy credentials", async () => {
  const { service, filePath } = await createService()
  await service.setCustomModel({
    model: "legacy", baseUrl: "https://legacy.example/v1", token: "legacy-key",
  })
  const first = await service.saveOpenAICompatibleProvider({
    name: "Local", baseUrl: "http://localhost:1234/v1",
    apiKey: "first-secret", models: ["local-model"],
  })
  const second = await service.saveOpenAICompatibleProvider({
    name: "Remote", baseUrl: "https://other.example/v1",
    apiKey: "second-secret", models: ["remote-model"],
  })
  expect(first.id).not.toBe(second.id)
  const updated = await service.saveOpenAICompatibleProvider({
    id: first.id, name: "Renamed", baseUrl: first.baseUrl, models: ["new-model"],
  })
  expect(updated.apiKey).toBe("first-secret")
  const stored = await service.getSecrets()
  expect(stored.openaiCompatible).toHaveLength(2)
  expect(stored.customModel?.token).toBe("legacy-key")
  const disk = await readFile(filePath, "utf8")
  expect(disk).not.toContain("first-secret")
  expect(disk).not.toContain("second-secret")
  await service.removeOpenAICompatibleProvider(first.id)
  expect((await service.getSecrets()).openaiCompatible?.map(p => p.id)).toEqual([second.id])
  expect((await service.getSecrets()).customModel?.model).toBe("legacy")
})

it("requires key re-entry before changing a compatible provider origin", async () => {
  const { service } = await createService()
  const row = await service.saveOpenAICompatibleProvider({
    name: "A", baseUrl: "https://a.example/v1", apiKey: "private-key",
  })
  await expect(service.saveOpenAICompatibleProvider({
    id: row.id, name: "A", baseUrl: "https://b.example/v1",
  })).rejects.toThrow("API key")
  expect((await service.getSecrets()).openaiCompatible?.[0].baseUrl).toBe("https://a.example/v1")
  const cleared = await service.saveOpenAICompatibleProvider({
    id: row.id, name: "B", baseUrl: "https://b.example/v1", apiKey: "",
  })
  expect(cleared.apiKey).toBe("")
})

it("stores the model filter and preset, keeps them on a later save, clears them with null, and reads old rows as show-all", async () => {
  const { service, filePath } = await createService()
  const row = await service.saveOpenAICompatibleProvider({
    name: "Outrun", baseUrl: "https://api.outrun.to/v1", apiKey: "outrun-secret", presetId: "outrun",
    models: ["a", "b"], modelFilter: { mode: "only", ids: ["a", "b", "a"] },
  })
  expect(row.modelFilter).toEqual({ mode: "only", ids: ["a", "b"] })
  expect(row.presetId).toBe("outrun")
  // A save that does not mention them (mobile) keeps both.
  const renamed = await service.saveOpenAICompatibleProvider({ id: row.id, name: "Outrun 2", baseUrl: row.baseUrl })
  expect(renamed.modelFilter).toEqual({ mode: "only", ids: ["a", "b"] })
  expect(renamed.presetId).toBe("outrun")
  expect((await service.getSecrets()).openaiCompatible?.[0]?.modelFilter?.mode).toBe("only")
  expect(await readFile(filePath, "utf8")).not.toContain("outrun-secret")
  const cleared = await service.saveOpenAICompatibleProvider({ id: row.id, name: "Outrun 2", baseUrl: row.baseUrl, modelFilter: null, presetId: null })
  expect(cleared.modelFilter).toBeUndefined()
  expect(cleared.presetId).toBeUndefined()
  // A row stored before the fields existed has neither.
  const old = await service.saveOpenAICompatibleProvider({ name: "Old", baseUrl: "http://localhost:1234/v1" })
  expect(old).not.toHaveProperty("modelFilter")
  expect(old).not.toHaveProperty("presetId")
})

it("keeps the VDS access key and proxy login encrypted, and removes them with null", async () => {
  const { service, filePath } = await createService()
  await service.setVdsAccess({ privateKey: "PRIVATE-KEY-BODY", publicKey: "ssh-ed25519 AAAA gora-vds", proxyUsername: "gabc", proxyPassword: "ProxyPassW0rd" })
  expect((await service.getSecrets()).vdsAccess).toEqual({ privateKey: "PRIVATE-KEY-BODY", publicKey: "ssh-ed25519 AAAA gora-vds", proxyUsername: "gabc", proxyPassword: "ProxyPassW0rd" })
  const raw = await readFile(filePath, "utf8")
  expect(raw).not.toContain("PRIVATE-KEY-BODY")
  expect(raw).not.toContain("ProxyPassW0rd")
  await service.setVdsAccess(null)
  expect((await service.getSecrets()).vdsAccess).toBeUndefined()
})
