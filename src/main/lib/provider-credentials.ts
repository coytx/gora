import { randomUUID } from "node:crypto"
import {
  openAICompatibleSaveSchema,
  isOpenAICompatibleProviderId,
  type OpenAICompatibleProviderInput,
  type PublicOpenAICompatibleProvider,
} from "../../shared/openai-compatible"
import { STUDIO_PROVIDERS, type StudioProviderId } from "../../shared/studio"
import { getRuntime } from "../runtime"
import { asSafeStorageLike } from "../runtime/secret-store"
import { copyFile } from "node:fs/promises"
import { join } from "node:path"
import {
  SafeStorageDecryptError,
  SafeStorageJsonStore,
  type SafeStorageLike,
} from "./safe-storage"

export interface StoredEgressProxyAuth {
  username: string
  password: string
}

/** What the automatic VDS setup keeps: the key Gora logs in to the VDS with and the proxy login it generated. Never the VDS password. */
export interface StoredVdsAccess {
  privateKey: string
  publicKey: string
  proxyUsername: string
  proxyPassword: string
}

export interface StoredCustomModelCredential {
  model: string
  baseUrl: string
  token: string
}

/** Moonshot Open Platform key for Kimi Code CLI (passed as KIMI_MODEL_* env). */
export interface StoredKimiApiCredential {
  apiKey: string
  model: string
  baseUrl: string
}

export const KIMI_DEFAULT_BASE_URL = "https://api.moonshot.ai/v1"
export const KIMI_DEFAULT_MODEL = "kimi-k2-turbo-preview"

export type StoredOpenAICompatibleProvider = Omit<PublicOpenAICompatibleProvider, "hasApiKey"> & { apiKey: string }

function compatibleProviders(value: unknown): StoredOpenAICompatibleProvider[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    const parsed = openAICompatibleSaveSchema.safeParse(item)
    if (!parsed.success || !isOpenAICompatibleProviderId(parsed.data.id)) return []
    const row = parsed.data
    return [{
      id: row.id!,
      name: row.name,
      baseUrl: row.baseUrl,
      apiKey: row.apiKey ?? "",
      models: row.models ?? [],
      defaultModel: row.defaultModel ?? null,
      enabled: row.enabled ?? true,
      ...(row.modelFilter ? { modelFilter: row.modelFilter } : {}),
      ...(row.presetId ? { presetId: row.presetId } : {}),
    }]
  })
}

/** Speech engine keys (Settings → Голос); see `src/main/lib/voice`. */
export const VOICE_KEY_PROVIDERS = ["openai", "groq", "deepgram", "elevenlabs", "yandex"] as const
export type VoiceKeyProvider = (typeof VOICE_KEY_PROVIDERS)[number]
export type StoredVoiceKeys = Partial<Record<VoiceKeyProvider, string>> & { yandexFolderId?: string }

/** Keys saved in Студия (Me → Студия), one per image/video provider; see `src/main/lib/studio/keys.ts`. */
export type StoredStudioKeys = Partial<Record<StudioProviderId, string>>

/** Keys of custom Студия providers (added as data): provider id (the spec id) → key slot → key. Server side only. */
export type StoredStudioCustomKeys = Record<string, Record<string, string>>

export interface ProviderSecrets {
  openaiCompatible?: StoredOpenAICompatibleProvider[]
  voice?: StoredVoiceKeys
  studio?: StoredStudioKeys
  studioCustom?: StoredStudioCustomKeys
  /** The owner's Hugging Face token (Студия → add a model from a link), for gated repositories. Sent to huggingface.co only. */
  huggingface?: string
  cursorApiKey?: string
  codexApiKey?: string
  customModel?: StoredCustomModelCredential
  kimi?: StoredKimiApiCredential
  /** Login of the egress proxy (Settings → Сервер → Прокси / VDS); the URL itself holds no credentials. */
  egressProxy?: StoredEgressProxyAuth
  /** Settings → Сервер → Прокси / VDS → «Настроить VDS автоматически»: the SSH key and the generated proxy login. */
  vdsAccess?: StoredVdsAccess
}

export interface LegacyProviderSecrets {
  cursorApiKey?: string
  codexApiKey?: string
  customModel?: {
    model?: string
    baseUrl?: string
    token?: string
  }
}

type StoredProviderSecrets = ProviderSecrets & {
  version: 1
}

type ChangeListener = (revision: number) => void

const clean = (value: string | null | undefined): string =>
  typeof value === "string" ? value.trim() : ""

/**
 * Decrypted secrets are reused briefly so a single turn (availability check +
 * runtime secrets) costs one safeStorage decrypt. Writes invalidate it.
 */
const SECRETS_CACHE_TTL_MS = 5_000

function normalizeStoredSecrets(
  stored: StoredProviderSecrets | null,
): ProviderSecrets {
  if (!stored) return {}
  const compatible = compatibleProviders(stored.openaiCompatible)
  const voice: StoredVoiceKeys = {}
  for (const id of VOICE_KEY_PROVIDERS) if (clean(stored.voice?.[id])) voice[id] = clean(stored.voice?.[id])
  if (clean(stored.voice?.yandexFolderId)) voice.yandexFolderId = clean(stored.voice?.yandexFolderId)
  const studio: StoredStudioKeys = {}
  for (const id of STUDIO_PROVIDERS) if (clean(stored.studio?.[id])) studio[id] = clean(stored.studio?.[id])
  const studioCustom: StoredStudioCustomKeys = {}
  for (const [id, slots] of Object.entries(stored.studioCustom ?? {})) {
    if (!/^[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id) || typeof slots !== "object" || slots === null) continue
    const clean_: Record<string, string> = {}
    for (const [slot, value] of Object.entries(slots)) if (/^[a-z][a-z0-9_]{0,30}$/.test(slot) && clean(value)) clean_[slot] = clean(value)
    if (Object.keys(clean_).length) studioCustom[id] = clean_
  }
  return {
    ...(compatible.length ? { openaiCompatible: compatible } : {}),
    ...(Object.keys(voice).length ? { voice } : {}),
    ...(Object.keys(studio).length ? { studio } : {}),
    ...(Object.keys(studioCustom).length ? { studioCustom } : {}),
    ...(clean(stored.huggingface) ? { huggingface: clean(stored.huggingface) } : {}),
    ...(clean(stored.cursorApiKey)
      ? { cursorApiKey: clean(stored.cursorApiKey) }
      : {}),
    ...(clean(stored.codexApiKey)
      ? { codexApiKey: clean(stored.codexApiKey) }
      : {}),
    ...(stored.customModel &&
    clean(stored.customModel.model) &&
    clean(stored.customModel.baseUrl) &&
    clean(stored.customModel.token)
      ? {
          customModel: {
            model: clean(stored.customModel.model),
            baseUrl: clean(stored.customModel.baseUrl),
            token: clean(stored.customModel.token),
          },
        }
      : {}),
    ...(stored.egressProxy && (clean(stored.egressProxy.username) || stored.egressProxy.password)
      ? { egressProxy: { username: clean(stored.egressProxy.username), password: typeof stored.egressProxy.password === "string" ? stored.egressProxy.password : "" } }
      : {}),
    ...(stored.vdsAccess && clean(stored.vdsAccess.privateKey) && clean(stored.vdsAccess.publicKey)
      ? { vdsAccess: { privateKey: stored.vdsAccess.privateKey, publicKey: clean(stored.vdsAccess.publicKey), proxyUsername: clean(stored.vdsAccess.proxyUsername), proxyPassword: stored.vdsAccess.proxyPassword ?? "" } }
      : {}),
    ...(stored.kimi && clean(stored.kimi.apiKey)
      ? {
          kimi: {
            apiKey: clean(stored.kimi.apiKey),
            model: clean(stored.kimi.model) || KIMI_DEFAULT_MODEL,
            baseUrl: clean(stored.kimi.baseUrl) || KIMI_DEFAULT_BASE_URL,
          },
        }
      : {}),
  }
}

export class ProviderCredentialService {
  readonly #store: SafeStorageJsonStore<StoredProviderSecrets>
  readonly #filePath: string
  readonly #listeners = new Set<ChangeListener>()
  #writeQueue: Promise<void> = Promise.resolve()
  #revision = 0
  #secretsCache: { value: ProviderSecrets; expiresAt: number } | null = null
  #lastKnown: ProviderSecrets = {}

  constructor(options: {
    filePath: string
    safeStorage: SafeStorageLike
  }) {
    this.#filePath = options.filePath
    this.#store = new SafeStorageJsonStore<StoredProviderSecrets>(options)
  }

  get revision(): number {
    return this.#revision
  }

  get encryptionAvailable(): boolean {
    return this.#store.encryptionAvailable
  }

  subscribe(listener: ChangeListener): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  async getSecrets(): Promise<ProviderSecrets> {
    const cached = this.#secretsCache
    if (cached && cached.expiresAt > Date.now()) return { ...cached.value }
    const revision = this.#revision
    let stored: StoredProviderSecrets | null
    try {
      stored = await this.#store.load()
    } catch (error) {
      if (error instanceof SafeStorageDecryptError) {
        console.error(
          "[providers] stored credentials exist but could not be unlocked",
        )
        return {}
      }
      throw error
    }
    const value = normalizeStoredSecrets(stored)
    if (revision === this.#revision) {
      this.#lastKnown = value
      this.#secretsCache = {
        value,
        expiresAt: Date.now() + SECRETS_CACHE_TTL_MS,
      }
    }
    return { ...value }
  }

  /**
   * Last decrypted secrets without touching storage. Synchronous engine env
   * builders use it; callers warm it with getSecrets() before spawning.
   */
  peekSecrets(): ProviderSecrets {
    return { ...this.#lastKnown }
  }

  /**
   * Credentials stored elsewhere (Claude accounts in the DB, CLI logins)
   * changed: bump the revision so every window refreshes provider status.
   */
  notifyExternalChange(): void {
    this.#revision += 1
    for (const listener of this.#listeners) listener(this.#revision)
  }

  async setKimiApiKey(input: {
    apiKey?: string
    model?: string
    baseUrl?: string
  }): Promise<void> {
    await this.#mutate((current) => {
      const apiKey = clean(input.apiKey) || clean(current.kimi?.apiKey)
      if (!apiKey) throw new Error("Kimi API key is required")
      const baseUrl = clean(input.baseUrl) || clean(current.kimi?.baseUrl) || KIMI_DEFAULT_BASE_URL
      if (!/^https?:\/\//.test(baseUrl)) throw new Error("Base URL must start with http(s)://")
      return {
        ...current,
        kimi: {
          apiKey,
          model: clean(input.model) || clean(current.kimi?.model) || KIMI_DEFAULT_MODEL,
          baseUrl,
        },
      }
    })
  }

  /** Set (any non-empty part) or clear (both empty) the login of the egress proxy. */
  async setEgressProxyAuth(input: StoredEgressProxyAuth): Promise<void> {
    const username = clean(input.username)
    const password = input.password ?? ""
    await this.#mutate(({ egressProxy: _removed, ...current }) => (username || password ? { ...current, egressProxy: { username, password } } : current))
  }

  /** Stores (or with null removes) the VDS access key and the proxy login the automatic setup generated. */
  async setVdsAccess(value: StoredVdsAccess | null): Promise<void> {
    await this.#mutate(({ vdsAccess: _removed, ...current }) => (value ? { ...current, vdsAccess: value } : current))
  }

  async clearKimiApiKey(): Promise<void> {
    await this.#mutate(({ kimi: _removed, ...current }) => current)
  }

  async saveOpenAICompatibleProvider(raw: OpenAICompatibleProviderInput): Promise<StoredOpenAICompatibleProvider> {
    const input = openAICompatibleSaveSchema.parse(raw)
    let saved!: StoredOpenAICompatibleProvider
    await this.#mutate(current => {
      const providers = current.openaiCompatible ?? []
      const existing = input.id ? providers.find(row => row.id === input.id) : undefined
      if (input.id && !existing) throw new Error("OpenAI-compatible provider not found")
      if (
        existing?.apiKey && input.apiKey === undefined &&
        new URL(existing.baseUrl).origin !== new URL(input.baseUrl).origin
      ) {
        throw new Error("Changing server origin requires entering the API key again, or explicitly clearing it.")
      }
      const models = input.models ?? existing?.models ?? []
      const defaultModel = input.defaultModel === undefined ? existing?.defaultModel ?? models[0] ?? null : input.defaultModel
      saved = {
        id: existing?.id ?? `openai:${randomUUID()}`,
        name: input.name,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey === undefined ? existing?.apiKey ?? "" : input.apiKey,
        models,
        defaultModel,
        enabled: input.enabled ?? existing?.enabled ?? true,
      }
      const modelFilter = input.modelFilter === undefined ? existing?.modelFilter : input.modelFilter ?? undefined
      if (modelFilter) saved.modelFilter = modelFilter
      const presetId = input.presetId === undefined ? existing?.presetId : input.presetId ?? undefined
      if (presetId) saved.presetId = presetId
      return { ...current, openaiCompatible: [...providers.filter(row => row.id !== saved.id), saved] }
    })
    return saved
  }

  async removeOpenAICompatibleProvider(id: string): Promise<void> {
    await this.#mutate(current => ({
      ...current,
      openaiCompatible: (current.openaiCompatible ?? []).filter(row => row.id !== id),
    }))
  }

  /** Set (non-empty) or clear (empty) a speech engine key. */
  async setVoiceKey(provider: VoiceKeyProvider | "yandexFolderId", value: string): Promise<void> {
    const next = clean(value)
    await this.#mutate((current) => {
      const { [provider]: _removed, ...rest } = current.voice ?? {}
      const voice: StoredVoiceKeys = next ? { ...rest, [provider]: next } : rest
      const { voice: _old, ...others } = current
      return Object.keys(voice).length ? { ...others, voice } : others
    })
  }

  /** Set (non-empty) or clear (empty) the key Студия uses for an image/video provider. */
  async setStudioKey(provider: StudioProviderId, value: string): Promise<void> {
    const next = clean(value)
    await this.#mutate((current) => {
      const { [provider]: _removed, ...rest } = current.studio ?? {}
      const studio: StoredStudioKeys = next ? { ...rest, [provider]: next } : rest
      const { studio: _old, ...others } = current
      return Object.keys(studio).length ? { ...others, studio } : others
    })
  }

  /** Set (non-empty) or clear (empty) the key of one slot of a custom Студия provider. */
  async setStudioCustomKey(providerId: string, slot: string, value: string): Promise<void> {
    const next = clean(value)
    await this.#mutate((current) => {
      const all = { ...(current.studioCustom ?? {}) }
      const slots = { ...(all[providerId] ?? {}) }
      if (next) slots[slot] = next
      else delete slots[slot]
      if (Object.keys(slots).length) all[providerId] = slots
      else delete all[providerId]
      const { studioCustom: _old, ...others } = current
      return Object.keys(all).length ? { ...others, studioCustom: all } : others
    })
  }

  /** Remove every key of a custom Студия provider. */
  async clearStudioCustomKeys(providerId: string): Promise<void> {
    await this.#mutate((current) => {
      const { [providerId]: _removed, ...rest } = current.studioCustom ?? {}
      const { studioCustom: _old, ...others } = current
      return Object.keys(rest).length ? { ...others, studioCustom: rest } : others
    })
  }

  /** Set (non-empty) or clear (empty) the Hugging Face token. */
  async setHuggingFaceToken(value: string): Promise<void> {
    const next = clean(value)
    await this.#mutate((current) => {
      const { huggingface: _old, ...others } = current
      return next ? { ...others, huggingface: next } : others
    })
  }

  async setCursorApiKey(apiKey: string): Promise<void> {
    const value = clean(apiKey)
    if (!value) throw new Error("Cursor API key is required")
    await this.#mutate((current) => ({ ...current, cursorApiKey: value }))
  }

  async clearCursorApiKey(): Promise<void> {
    await this.#mutate(({ cursorApiKey: _removed, ...current }) => current)
  }

  async setCodexApiKey(apiKey: string): Promise<void> {
    const value = clean(apiKey)
    if (!value.startsWith("sk-")) {
      throw new Error("Codex API key must start with sk-")
    }
    await this.#mutate((current) => ({ ...current, codexApiKey: value }))
  }

  async clearCodexApiKey(): Promise<void> {
    await this.#mutate(({ codexApiKey: _removed, ...current }) => current)
  }

  async setCustomModel(input: {
    model: string
    baseUrl: string
    token?: string
  }): Promise<void> {
    const model = clean(input.model)
    const baseUrl = clean(input.baseUrl)
    if (!model || !baseUrl) {
      throw new Error("Model and base URL are required")
    }
    await this.#mutate((current) => {
      const token = clean(input.token) || clean(current.customModel?.token)
      if (!token) throw new Error("API token is required")
      return {
        ...current,
        customModel: { model, baseUrl, token },
      }
    })
  }

  async clearCustomModel(): Promise<void> {
    await this.#mutate(({ customModel: _removed, ...current }) => current)
  }

  /**
   * One-time bridge from historical renderer localStorage. Existing encrypted
   * values win so opening a second window cannot overwrite newer Settings.
   */
  async migrateLegacy(input: LegacyProviderSecrets): Promise<boolean> {
    const cursorApiKey = clean(input.cursorApiKey)
    const codexApiKey = clean(input.codexApiKey)
    const model = clean(input.customModel?.model)
    const baseUrl = clean(input.customModel?.baseUrl)
    const token = clean(input.customModel?.token)
    if (!cursorApiKey && !codexApiKey && !(model && baseUrl && token)) {
      return false
    }
    let changed = false
    await this.#mutate((current) => {
      const next = { ...current }
      if (!current.cursorApiKey && cursorApiKey) {
        next.cursorApiKey = cursorApiKey
        changed = true
      }
      if (!current.codexApiKey && codexApiKey.startsWith("sk-")) {
        next.codexApiKey = codexApiKey
        changed = true
      }
      if (!current.customModel && model && baseUrl && token) {
        next.customModel = { model, baseUrl, token }
        changed = true
      }
      return next
    }, false)
    return changed
  }

  async #mutate(
    update: (current: ProviderSecrets) => ProviderSecrets,
    alwaysNotify = true,
  ): Promise<void> {
    const operation = this.#writeQueue.then(async () => {
      this.#secretsCache = null
      const current = await this.#loadForWrite()
      const next = update(current)
      await this.#store.save({ version: 1, ...next })
      this.#secretsCache = null
      this.#lastKnown = normalizeStoredSecrets({ version: 1, ...next })
      if (alwaysNotify || JSON.stringify(current) !== JSON.stringify(next)) {
        this.#revision += 1
        for (const listener of this.#listeners) listener(this.#revision)
      }
    })
    this.#writeQueue = operation.catch(() => undefined)
    await operation
  }

  /**
   * Strict load for read-modify-write. Unlike getSecrets() this never turns
   * an unreadable blob into `{}` silently: saving on top of that would wipe
   * every stored provider key. Instead the unreadable blob is preserved in a
   * timestamped backup before the write proceeds; if the backup cannot be
   * made, the write is aborted.
   */
  async #loadForWrite(): Promise<ProviderSecrets> {
    try {
      return normalizeStoredSecrets(await this.#store.load())
    } catch (error) {
      if (!(error instanceof SafeStorageDecryptError)) throw error
      const backupPath = `${this.#filePath}.unreadable-${Date.now()}.bak`
      try {
        await copyFile(this.#filePath, backupPath)
      } catch (backupError) {
        console.error(
          "[providers] refusing to overwrite unreadable credentials:",
          backupError,
        )
        throw new SafeStorageDecryptError(
          "Stored provider credentials could not be unlocked and could not be backed up; refusing to overwrite them.",
        )
      }
      console.error(
        `[providers] stored credentials could not be unlocked; preserved a backup at ${backupPath} before saving new values`,
      )
      return {}
    }
  }
}

let providerCredentialService: ProviderCredentialService | null = null

export function getProviderCredentialService(): ProviderCredentialService {
  if (!providerCredentialService) {
    providerCredentialService = new ProviderCredentialService({
      filePath: join(getRuntime().host.paths.data, "provider-credentials.bin"),
      safeStorage: asSafeStorageLike(getRuntime().secrets),
    })
  }
  return providerCredentialService
}
