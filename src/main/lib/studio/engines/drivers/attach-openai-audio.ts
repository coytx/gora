/**
 * Студия engines: the attached gora-speech sidecar (speaches on the root Docker, reached by name on the gora_gora network).
 * Gora only READS it: it has no install, remove, start or stop here and is never restarted (it also serves dictation, which
 * keeps priority). Its models are whatever `/v1/models` lists, mapped through the catalogue's data for licences and voices.
 * It does not exist when GORA_VOICE_LOCAL_URL is unset. The TinyASR sidecar (GORA_VOICE_TINYASR_URL) is attached the same way.
 */
import type { StudioVoice } from "../../../../../shared/studio"
import type { StudioEngineModelSpec, StudioEngineSpec, StudioEngineStatus } from "../../../../../shared/studio-engines"
import { StudioFailure } from "../../errors"
import { ENGINE_TINYASR, ENGINE_VOICE_SERVER, KNOWN_SPEACHES_MODELS, TINYASR_MODEL } from "../catalog-data"
import { engineJson, type EngineFetch, type OriginRegistry } from "../engine-fetch"
import type { EngineRegistry } from "../registry"
import type { EngineDriverExt } from "./types"

const notManaged = () => new StudioFailure("unsupported", "The attached speech server is not managed by Studio")

/** «http://gora-speech:8000/v1/» → «http://gora-speech:8000» (null when the variable is unset or not http). */
export function attachBaseUrl(env: NodeJS.ProcessEnv, engineId?: string): string | null {
  const raw = (engineId === ENGINE_TINYASR ? env.GORA_VOICE_TINYASR_URL : env.GORA_VOICE_LOCAL_URL)?.trim()
  if (!raw || !/^https?:\/\//.test(raw)) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== "http:") return null
    return `${url.origin}`
  } catch { return null }
}

interface ListedModel { id?: unknown; task?: unknown; language?: unknown; voices?: unknown }

const isWhisper = (id: string, task: string) => task === "automatic-speech-recognition" || /whisper/i.test(id)

export function mapAttachedModel(entry: ListedModel): StudioEngineModelSpec | null {
  const id = typeof entry.id === "string" ? entry.id : null
  if (!id) return null
  const task = typeof entry.task === "string" ? entry.task : ""
  const known = KNOWN_SPEACHES_MODELS.get(id)
  const languages = Array.isArray(entry.language) ? entry.language.filter((l): l is string => typeof l === "string") : []
  if (id === TINYASR_MODEL.id) return { ...TINYASR_MODEL, languages }
  if (isWhisper(id, task)) {
    return known ? { ...known, source: { type: "attached" }, tier: "default" } : {
      id, kind: "transcript", audioKind: null, label: id.split("/").pop() ?? id, descriptionKey: "studio.engines.model.attached", languages: [], voices: [],
      source: { type: "attached" }, diskBytes: 0, ramBytes: 0, license: "unknown", commercialOk: null, tier: "default", speed: { realTimeFactor: null, secondsPerItem: null, measured: false },
    }
  }
  if (task === "text-to-speech" || /piper|kokoro/i.test(id)) {
    const listedVoices: StudioVoice[] = Array.isArray(entry.voices)
      ? (entry.voices as Array<{ id?: unknown; name?: unknown; language?: unknown }>).flatMap((v) => (typeof v.id === "string" ? [{ id: v.id, label: typeof v.name === "string" ? v.name : v.id, language: typeof v.language === "string" ? v.language : null }] : []))
      : []
    const base = known ?? {
      id, kind: "audio" as const, audioKind: "speech" as const, label: id.split("/").pop() ?? id, descriptionKey: "studio.engines.model.attached", languages, voices: [],
      source: { type: "attached" as const }, diskBytes: 0, ramBytes: 0, license: "unknown", commercialOk: null, tier: "light" as const, speed: { realTimeFactor: null, secondsPerItem: null, measured: false },
    }
    return { ...base, languages: languages.length ? languages : base.languages, voices: base.voices.length ? base.voices : listedVoices, source: { type: "attached" } }
  }
  return null
}

export class AttachOpenAiAudioDriver implements EngineDriverExt {
  readonly spec: StudioEngineSpec
  readonly #env: NodeJS.ProcessEnv
  readonly #fetch: EngineFetch
  readonly #origins: OriginRegistry
  readonly #registry: EngineRegistry

  constructor(spec: StudioEngineSpec, deps: { env: NodeJS.ProcessEnv; fetch: EngineFetch; origins: OriginRegistry; registry: EngineRegistry }) {
    this.spec = spec
    this.#env = deps.env
    this.#fetch = deps.fetch
    this.#origins = deps.origins
    this.#registry = deps.registry
  }

  hidden(): boolean { return this.spec.id === ENGINE_VOICE_SERVER && this.#registry.settings().voiceServerHidden }

  async endpoint(): Promise<{ baseUrl: string; apiKey: string | null }> {
    const baseUrl = attachBaseUrl(this.#env, this.spec.id)
    if (!baseUrl) throw new StudioFailure("engine-unavailable", "No speech server is configured")
    this.#origins.add(baseUrl)
    return { baseUrl, apiKey: null }
  }

  async #list(): Promise<ListedModel[]> {
    const { baseUrl } = await this.endpoint()
    const { json } = await engineJson(this.#fetch, { url: `${baseUrl}/v1/models`, headersTimeoutMs: 6000, bodyTimeoutMs: 8000, maxBytes: 8 * 1024 * 1024 })
    const data = (json as { data?: unknown } | null)?.data
    return Array.isArray(data) ? (data as ListedModel[]) : []
  }

  async health(): Promise<boolean> {
    try { await this.#list(); return true } catch { return false }
  }

  async discover(): Promise<StudioEngineModelSpec[]> {
    return (await this.#list()).flatMap((entry) => { const m = mapAttachedModel(entry); return m ? [m] : [] })
  }

  async state(): Promise<StudioEngineStatus> {
    const base = { id: this.spec.id, target: this.spec.target, runtime: this.spec.runtime, progress: null, limits: { memoryBytes: 0, threads: 0, idleStopSec: 0 }, usage: { diskBytes: 0, memoryBytes: null, cpuPercent: null, lastUsedAt: null }, preflight: { ok: true, reasonKey: null }, error: null }
    if (!attachBaseUrl(this.#env, this.spec.id)) return { ...base, state: "unavailable", models: [] }
    try {
      const models = await this.discover()
      return { ...base, state: "ready", models: models.map((m) => ({ id: m.id, state: "ready" as const, diskBytes: 0, error: null })) }
    } catch {
      return { ...base, state: "offline", models: [] }
    }
  }

  hasModelReady(): boolean { return true }
  /** An attached engine's models are discovered over HTTP (see discover()); there is no static table. */
  allModels(): StudioEngineModelSpec[] { return [] }
  ensureRunning(): Promise<void> {
    return this.health().then((ok) => { if (!ok) throw new StudioFailure("engine-offline", "The speech server does not answer") })
  }
  async diagnose(): Promise<null> { return null }

  // Never managed: every mutating call refuses, and nothing here can reach a container.
  install(): Promise<void> { return Promise.reject(notManaged()) }
  installModel(): Promise<void> { return Promise.reject(notManaged()) }
  removeModel(): Promise<void> { return Promise.reject(notManaged()) }
  start(): Promise<void> { return Promise.reject(notManaged()) }
  stop(): Promise<void> { return Promise.reject(notManaged()) }
  remove(): Promise<void> { return Promise.reject(notManaged()) }
  applyLimits(): Promise<void> { return Promise.resolve() }
  restartForOrphan(): Promise<void> { return Promise.resolve() }
  reconcile(): Promise<string[]> { return Promise.resolve([]) }
}
