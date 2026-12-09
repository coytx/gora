/**
 * Студия: the owner's own image and video generation section (Space → Студия).
 *
 * The owner picks a model from a connected provider, writes a prompt, optionally adds reference images (an edit, or the
 * first frame of a video), and Gora runs the job on the server: it submits to the provider, polls long jobs, downloads the
 * result into Gora's asset store right away (providers delete outputs after an hour or a day) and keeps the history.
 *
 * This file is the contract between the server (main/lib/studio, trpc router `studio`) and the renderer
 * (renderer/features/studio). Provider adapters never leave the server; provider keys never reach the renderer.
 */
import { z } from "zod"

/** The built-in providers. Custom providers (added by agents or the owner as data, shared/studio-custom-providers.ts) are `custom:<id>`. */
export const STUDIO_PROVIDERS = ["openrouter", "fal", "replicate", "openai", "local-server", "local-mac"] as const
export type StudioBuiltinProviderId = (typeof STUDIO_PROVIDERS)[number]
export const STUDIO_CUSTOM_PREFIX = "custom:"
export type StudioCustomProviderId = `custom:${string}`
export type StudioProviderId = StudioBuiltinProviderId | StudioCustomProviderId
export const isCustomStudioProvider = (id: string): id is StudioCustomProviderId => /^custom:[a-z][a-z0-9-]{1,38}[a-z0-9]$/.test(id)
export const isBuiltinStudioProvider = (id: string): id is StudioBuiltinProviderId => (STUDIO_PROVIDERS as readonly string[]).includes(id)
export const isStudioProviderId = (id: string): id is StudioProviderId => isBuiltinStudioProvider(id) || isCustomStudioProvider(id)
export const studioProviderSchema = z.string().max(60).refine(isStudioProviderId, "Unknown provider").transform((id) => id as StudioProviderId)

/** Where a custom provider stands, as the connections list shows it. */
export type StudioCustomProviderState = "awaiting-approval" | "needs-key" | "ready" | "error" | "disabled"

export const STUDIO_KINDS = ["image", "video", "audio", "transcript"] as const
export type StudioKind = (typeof STUDIO_KINDS)[number]
export const studioKindSchema = z.enum(STUDIO_KINDS)

/** What an "audio" generation makes: speech from text, music from a description (and lyrics), a sound effect from a description. */
export const STUDIO_AUDIO_KINDS = ["speech", "music", "sfx"] as const
export type StudioAudioKind = (typeof STUDIO_AUDIO_KINDS)[number]
export const STUDIO_AUDIO_FORMATS = ["mp3", "wav", "ogg", "flac"] as const
export type StudioAudioFormat = (typeof STUDIO_AUDIO_FORMATS)[number]
export type StudioTimestamps = "none" | "segments" | "words"
/** Where a local model runs: the Gora server, or the owner's Mac (wave 2). */
export type StudioTarget = "server" | "mac"

/** Static facts about a provider (names, where to get a key). The renderer shows these; the server owns the adapters. */
export interface StudioProviderPreset {
  id: StudioProviderId
  name: string
  /** Same as `name` (the contract of the audio work calls it `label`). */
  label: string
  kinds: readonly StudioKind[]
  /** "cloud": a hosted provider with the owner's key. "local": a keyless engine on the server or the Mac. */
  family: "cloud" | "local"
  needsKey: boolean
  /** Where a local provider runs; null for cloud providers. */
  target: StudioTarget | null
  /** Empty for providers that need no key. */
  keyHint: string
  /** A key that does not start with this is still accepted, with a soft warning. */
  keyPrefix?: string
  /** Where the owner creates a key; empty for providers that need no key. */
  keyUrl: string
}

const cloud = (id: StudioProviderId, name: string, kinds: readonly StudioKind[], keyHint: string, keyUrl: string, keyPrefix?: string): StudioProviderPreset =>
  ({ id, name, label: name, kinds, family: "cloud", needsKey: true, target: null, keyHint, keyUrl, ...(keyPrefix ? { keyPrefix } : {}) })
const local = (id: StudioProviderId, name: string, target: StudioTarget): StudioProviderPreset =>
  ({ id, name, label: name, kinds: ["image", "audio", "transcript"], family: "local", needsKey: false, target, keyHint: "", keyUrl: "" })

/**
 * The presets of the BUILT-IN providers. Typed over every provider id so existing readers keep compiling, but a custom provider
 * (`custom:<id>`) has no entry here at run time: read presets through `studioPresetOf` (undefined for a custom provider) and
 * take a custom provider's name, kinds and key link from its view (`customProviderPreset`) or `StudioProviderStatus.custom`.
 */
export const STUDIO_PROVIDER_PRESETS: Record<StudioProviderId, StudioProviderPreset> = {
  openrouter: cloud("openrouter", "OpenRouter", ["image", "video", "audio", "transcript"], "sk-or-…", "https://openrouter.ai/settings/keys", "sk-or-"),
  fal: cloud("fal", "fal.ai", ["image", "video", "audio", "transcript"], "xxxxxxxx-…:…", "https://fal.ai/dashboard/keys"),
  replicate: cloud("replicate", "Replicate", ["image", "video", "audio", "transcript"], "r8_…", "https://replicate.com/account/api-tokens", "r8_"),
  openai: cloud("openai", "OpenAI", ["image", "audio", "transcript"], "sk-…", "https://platform.openai.com/api-keys", "sk-"),
  "local-server": local("local-server", "Gora server", "server"),
  "local-mac": local("local-mac", "Mac", "mac"),
}

/**
 * The preset of a BUILT-IN provider; undefined for a custom one (its name, kinds and key link come with its view,
 * `customProviderPreset` in shared/studio-custom-providers.ts, or `StudioProviderStatus.custom`).
 */
export const studioPresetOf = (id: string): StudioProviderPreset | undefined => (isBuiltinStudioProvider(id) ? STUDIO_PROVIDER_PRESETS[id] : undefined)

/**
 * Where a provider's key comes from. "studio": saved in Студия. "reused": Gora already holds a key for this provider
 * elsewhere (an OpenRouter connection, the OpenAI voice key) and Студия uses it until the owner saves its own.
 */
export type StudioKeySource = "studio" | "reused" | "none" | null

/** State of a local engine as the provider list shows it (full detail: shared/studio-engines.ts). */
export type StudioEngineState = "unavailable" | "absent" | "installing" | "stopped" | "starting" | "ready" | "error" | "offline"

export interface StudioProviderStatus {
  id: StudioProviderId
  connected: boolean
  keySource: StudioKeySource
  /** Human label of the reused key's place, e.g. "подключение «OpenRouter»", when keySource is "reused". */
  reusedFrom: string | null
  /** Last 4 characters of the key in use, for recognition; never more. */
  keyTail: string | null
  /** The last catalog or test failure for this provider (code + short redacted message), if any. */
  lastError: StudioError | null
  /** Local providers only: the engine behind them. Absent or null for cloud providers. */
  engine?: { target: StudioTarget; state: StudioEngineState; online: boolean | null } | null
  /** Custom providers only (id is `custom:<id>`): what the preset would say, and where the provider stands. */
  custom?: { label: string; host: string; kinds: StudioKind[]; state: StudioCustomProviderState; addedByAgent: boolean; pricesConfirmed: boolean; hasPending: boolean } | null
}

export const STUDIO_ERROR_CODES = [
  "no-key", "unauthorized", "insufficient-credits", "rate-limited", "moderation", "bad-request",
  "unsupported", "timeout", "unreachable", "provider-error", "download-failed", "too-large", "canceled", "interrupted", "internal",
  "engine-not-installed", "engine-unavailable", "engine-starting", "engine-out-of-memory", "engine-offline",
  "unsupported-media", "input-too-long", "interrupted-local", "speech-join-failed", "engine-start-failed",
  // A speech model refused one part of the request; the provider's own text is the error message.
  "voice-required", "format-unsupported", "speed-unsupported", "instructions-unsupported", "speech-convert-failed",
] as const
export type StudioErrorCode = (typeof STUDIO_ERROR_CODES)[number]
/** `message` is the provider's own text with keys and tokens redacted; the renderer shows a localized line for `code`. */
export interface StudioError { code: StudioErrorCode; message: string | null }

/** How a model is billed, as far as the provider says. usd is per unit. "free": a local model or a provider's free tier (usd is 0). */
export interface StudioPrice {
  unit: "image" | "second" | "megapixel" | "request" | "minute" | "kchars" | "free"
  usd: number
  /** The figure is Gora's estimate rather than the provider's price list. */
  estimated?: boolean
  /**
   * The figure was declared by the author of a custom provider (an agent) and the owner has not confirmed it. Agents' cost estimates
   * treat such a price as unknown (an approval card, the unpriced reserve); Студия's own books still use it.
   */
  unverified?: boolean
}

export interface StudioVoice { id: string; label: string; language: string | null; gender?: "f" | "m" | null }

/** What a local model adds: where it runs and how fast, as data. `measured` is false until the speed was measured on this machine. */
export interface StudioLocalInfo {
  engine: string
  target: StudioTarget
  lane: "heavy" | "light" | "attach"
  /** Seconds per item, or per minute of audio for a transcript. */
  expectedSeconds: number | null
  /** Transcript and speech: seconds of work per second of audio. */
  realTimeFactor: number | null
  license: string | null
  commercialOk: boolean | null
  measured: boolean
}

export interface StudioModel {
  provider: StudioProviderId
  /** The provider's own id: "black-forest-labs/flux.2-pro", "fal-ai/flux/dev", "google/veo-3.1", "gpt-image-2". */
  id: string
  kind: StudioKind
  label: string
  description: string | null
  /** Reference images: none; optional (edit / image-to-video); required (an image-only model, e.g. image-to-video). */
  imageInput: "none" | "optional" | "required"
  /** How many reference images the model takes when it takes any. */
  maxInputImages: number
  /** Offered aspect ratios, e.g. ["1:1","16:9","9:16"]; empty: the model decides. */
  aspectRatios: string[]
  /** Offered resolutions: images "1K" | "2K" | "4K" or "1024x1024"; video "480p" | "720p" | "1080p". Empty: default. */
  resolutions: string[]
  /** Video lengths in seconds the model accepts; empty for images (or "the model decides"). */
  durations: number[]
  /** Images per request (1 for video). */
  maxCount: number
  /** The video model can generate sound. */
  audio: boolean
  price: StudioPrice | null
  /** Set when kind is "audio". */
  audioKind: StudioAudioKind | null
  voices: StudioVoice[]
  /** The voice used when the request names none (the first of `voices`); null: the provider decides or none is known. */
  voiceDefault: string | null
  /** The formats the model makes itself ("mp3", "wav", "pcm"); `formats` is what Gora delivers, converting on the server where they differ. Empty: not known. */
  nativeFormats: string[]
  /** Languages the model speaks or hears; empty: any or automatic. */
  languages: string[]
  /** Characters per request; longer text is chunked. */
  textMax: number | null
  /** Characters in all, after chunking; null: STUDIO_LIMITS.speechTextMax. */
  textTotalMax: number | null
  lyrics: boolean
  instrumental: boolean
  instructions: boolean
  speed: { min: number; max: number } | null
  /** Audio input: transcription needs it ("required"), voice conversion could take it. */
  audioInput: "none" | "optional" | "required"
  /** Per call; audio-prep splits longer input. */
  maxInputBytes: number | null
  maxInputSeconds: number | null
  timestamps: ("segments" | "words")[]
  diarize: boolean
  formats: StudioAudioFormat[]
  /** The longest audio this model makes in one call, seconds. */
  durationMax: number | null
  free: boolean
  /** Set for local models. */
  local: StudioLocalInfo | null
}

type StudioModelRequired = Pick<StudioModel, "id" | "kind" | "provider" | "label">

/** A full model from the few fields a source knows; everything else takes its neutral value. */
export function withStudioModelDefaults(p: Partial<StudioModel> & StudioModelRequired): StudioModel {
  return {
    description: null, imageInput: "none", maxInputImages: 0, aspectRatios: [], resolutions: [], durations: [], maxCount: 1, audio: false, price: null,
    audioKind: null, voices: [], voiceDefault: null, nativeFormats: [], languages: [], textMax: null, textTotalMax: null, lyrics: false, instrumental: false, instructions: false,
    speed: null, audioInput: "none", maxInputBytes: null, maxInputSeconds: null, timestamps: [], diarize: false, formats: [], durationMax: null,
    free: false, local: null,
    ...p,
  }
}

export interface StudioTranscriptSegment { start: number; end: number; text: string; speaker: string | null }
export interface StudioTranscriptWord { start: number; end: number; word: string }
/** A finished transcription. `words` is null when the model gave no word times; `truncated` when a size cap cut it. */
export interface StudioTranscript {
  language: string | null
  durationSec: number | null
  text: string
  segments: StudioTranscriptSegment[]
  words: StudioTranscriptWord[] | null
  truncated: boolean
}

export interface StudioCatalog {
  kind: StudioKind
  models: StudioModel[]
  /** Providers whose catalog failed this time (the rest still show). */
  errors: { provider: StudioProviderId; error: StudioError }[]
  /** When the catalog was fetched (ms); the server caches it for an hour per provider. */
  fetchedAt: number
}

export const STUDIO_LIMITS = {
  promptMax: 8000,
  inputImagesMax: 8,
  /** One reference image the owner uploads. */
  inputImageBytesMax: 20 * 1024 * 1024,
  countMax: 4,
  durationMax: 60,
  /** Jobs the server runs at once; the rest wait as "queued". */
  concurrentJobs: 4,
  /** The longest audio one request makes, seconds; a sound effect is shorter. */
  audioDurationMax: 600,
  sfxDurationMax: 30,
  speechTextMax: 20_000,
  lyricsMax: 4000,
  instructionsMax: 1000,
  /** One audio or video file given for transcription, and its length. */
  inputMediaBytesMax: 2 * 1024 ** 3,
  inputMediaSecondsMax: 4 * 3600,
  /** A stored transcript: word times are dropped first, then the text is truncated. */
  transcriptJsonBytesMax: 5 * 1024 ** 2,
  transcriptExcerptChars: 4000,
  /** A transcription's own context or vocabulary prompt. */
  transcriptPromptMax: 1000,
} as const

export const studioGenerateInput = z.object({
  provider: studioProviderSchema,
  model: z.string().trim().min(1).max(200),
  kind: studioKindSchema,
  /** Image and video: the picture. Speech: the text. Music and sound: the description. Transcript: optional context or vocabulary. */
  prompt: z.string().trim().max(STUDIO_LIMITS.speechTextMax).default(""),
  /** Asset ids of reference images: uploaded with studio.addInput, or outputs of earlier generations. */
  inputAssetIds: z.array(z.string().min(1).max(100)).max(STUDIO_LIMITS.inputImagesMax).default([]),
  aspectRatio: z.string().max(12).optional(),
  resolution: z.string().max(16).optional(),
  /** Seconds: video up to durationMax, audio up to audioDurationMax. */
  duration: z.number().int().min(1).max(STUDIO_LIMITS.audioDurationMax).optional(),
  count: z.number().int().min(1).max(STUDIO_LIMITS.countMax).default(1),
  audio: z.boolean().optional(),
  seed: z.number().int().min(0).max(2 ** 31 - 1).optional(),
  voice: z.string().max(200).optional(),
  language: z.string().max(16).optional(),
  speed: z.number().min(0.5).max(2).optional(),
  instructions: z.string().max(STUDIO_LIMITS.instructionsMax).optional(),
  lyrics: z.string().max(STUDIO_LIMITS.lyricsMax).optional(),
  instrumental: z.boolean().optional(),
  format: z.enum(STUDIO_AUDIO_FORMATS).optional(),
  /** The audio or video file to transcribe: studio.addAudioInput. */
  inputAudioAssetId: z.string().min(1).max(100).optional(),
  timestamps: z.enum(["none", "segments", "words"]).optional(),
  diarize: z.boolean().optional(),
}).strict().superRefine((input, ctx) => {
  const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message })
  if (input.kind === "transcript") {
    if (!input.inputAudioAssetId) issue("inputAudioAssetId", "A transcript needs an audio file")
    if (input.prompt.length > STUDIO_LIMITS.transcriptPromptMax) issue("prompt", `The context is at most ${STUDIO_LIMITS.transcriptPromptMax} characters`)
    if (input.duration !== undefined) issue("duration", "A transcript has no duration")
    return
  }
  if (input.prompt.length === 0) issue("prompt", "The prompt is empty")
  if (input.inputAudioAssetId) issue("inputAudioAssetId", "Only a transcript takes an audio file")
  if (input.kind === "audio") {
    if (input.prompt.length > STUDIO_LIMITS.speechTextMax) issue("prompt", `The text is at most ${STUDIO_LIMITS.speechTextMax} characters`)
  } else {
    if (input.prompt.length > STUDIO_LIMITS.promptMax) issue("prompt", `The prompt is at most ${STUDIO_LIMITS.promptMax} characters`)
    if (input.duration !== undefined && input.duration > STUDIO_LIMITS.durationMax) issue("duration", `The duration is at most ${STUDIO_LIMITS.durationMax} seconds`)
  }
})
export type StudioGenerateInput = z.infer<typeof studioGenerateInput>

export const STUDIO_STATUSES = ["queued", "running", "done", "failed", "canceled"] as const
export type StudioStatus = (typeof STUDIO_STATUSES)[number]
export const isStudioActive = (status: StudioStatus): boolean => status === "queued" || status === "running"

export interface StudioOutput {
  assetId: string
  mime: string
  bytes: number
  width: number | null
  height: number | null
  durationSec: number | null
}

/** Who asked for a generation: the owner in Студия, or an agent from a chat (its tools; see shared/agent-toolsets.ts). */
export type StudioSource =
  | { kind: "owner" }
  | { kind: "agent"; chatId: string; subChatId: string; /** The chat or project title at the time, for the gallery line. */ label: string | null }

export interface StudioGenerationParams {
  aspectRatio: string | null
  resolution: string | null
  duration: number | null
  count: number
  audio: boolean | null
  seed: number | null
  audioKind: StudioAudioKind | null
  voice: string | null
  language: string | null
  speed: number | null
  instructions: string | null
  lyrics: string | null
  instrumental: boolean | null
  format: StudioAudioFormat | null
  inputAudioAssetId: string | null
  timestamps: StudioTimestamps | null
  diarize: boolean | null
  /** Length of the audio given for a transcript, seconds. */
  inputSeconds: number | null
}

/** The params of a row stored before the audio fields existed (or with a part missing). */
export function withStudioParamsDefaults(p: Partial<StudioGenerationParams> = {}): StudioGenerationParams {
  return {
    aspectRatio: null, resolution: null, duration: null, count: 1, audio: null, seed: null,
    audioKind: null, voice: null, language: null, speed: null, instructions: null, lyrics: null, instrumental: null,
    format: null, inputAudioAssetId: null, timestamps: null, diarize: null, inputSeconds: null,
    ...p,
  } as StudioGenerationParams
}

export interface StudioGeneration {
  id: string
  source: StudioSource
  kind: StudioKind
  provider: StudioProviderId
  model: string
  modelLabel: string
  prompt: string
  params: StudioGenerationParams
  inputAssetIds: string[]
  status: StudioStatus
  error: StudioError | null
  /** 0..1 when the provider reports it, else null (the renderer shows elapsed time instead). */
  progress: number | null
  outputs: StudioOutput[]
  /** Spend in USD: the provider's own figure when it gives one, else Gora's estimate from the model price. */
  costUsd: number | null
  costEstimated: boolean
  /** Set for kind "transcript" once it is done. */
  transcript: StudioTranscript | null
  favorite: boolean
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

export const studioListInput = z.object({
  kind: z.enum(["all", ...STUDIO_KINDS]).default("all"),
  /**
   * Which kinds "all" covers. Absent (an old client): image and video only, so a build that does not know audio never
   * receives a row it cannot draw. The current renderer always sends it.
   */
  kinds: z.array(studioKindSchema).max(STUDIO_KINDS.length).optional(),
  favorites: z.boolean().default(false),
  /** createdAt of the last item of the previous page. */
  before: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(40),
}).strict()
export type StudioListInput = z.infer<typeof studioListInput>

export interface StudioListPage {
  items: StudioGeneration[]
  /** Pass as `before` for the next page; null at the end. */
  nextBefore: number | null
  /** Whether any job is queued or running (the renderer polls faster while true). */
  active: boolean
}

export interface StudioSpend {
  todayUsd: number
  monthUsd: number
  byProvider: { provider: StudioProviderId; monthUsd: number }[]
  /** Part of the month total is Gora's estimate rather than the provider's figure. */
  includesEstimates: boolean
}

export const studioAddAudioInputInput = z.object({ assetId: z.string().min(1).max(100) }).strict()
/** An audio or video file prepared for transcription (studio.addAudioInput). */
export interface StudioAudioInput { assetId: string; mime: string; bytes: number; durationSec: number; hasVideo: boolean }
/** What a transcription accepts: audio files, and the sound of a video. */
export const STUDIO_AUDIO_INPUT_MIMES: readonly string[] = [
  "audio/mpeg", "audio/wav", "audio/x-wav", "audio/mp4", "audio/x-m4a", "audio/aac", "audio/ogg", "audio/opus", "audio/flac", "audio/webm",
  "video/mp4", "video/quicktime", "video/webm",
]

export const studioAddInputInput = z.object({
  name: z.string().trim().min(1).max(200),
  mime: z.enum(["image/png", "image/jpeg", "image/webp"]),
  base64: z.string().min(1).max(Math.ceil((STUDIO_LIMITS.inputImageBytesMax * 4) / 3) + 8),
}).strict()

/**
 * The `studio` tRPC router (main/lib/trpc/routers/studio.ts):
 *   providers()                         → StudioProviderStatus[]               query
 *   setKey({ provider, key })           → StudioProviderStatus                 mutation, owner only; tests the key first, saves only if it works
 *   clearKey({ provider })              → StudioProviderStatus                 mutation, owner only; removes the Студия key (a reused key stays where it lives)
 *   testKey({ provider })               → { ok: true } | { ok: false, error } mutation
 *   catalog({ kind, refresh? })         → StudioCatalog                        query
 *   addInput(studioAddInputInput)       → { assetId }                          mutation (a reference image)
 *   generate(studioGenerateInput)       → { id }                               mutation; returns at once, the job runs on the server
 *   list(studioListInput)               → StudioListPage                       query
 *   get({ id })                         → StudioGeneration | null              query
 *   cancel({ id })                      → StudioGeneration                     mutation (queued: dropped; running: provider cancel when it has one, then canceled)
 *   remove({ id })                      → { ok: true }                         mutation; deletes the record and its output assets (inputs stay)
 *   setFavorite({ id, favorite })       → StudioGeneration                     mutation
 *   spend()                             → StudioSpend                          query
 *   uploadAudioInput({ localPath })     → { assetId }                          desktop split mutation (the Mac file goes through /uploads as studio-input-audio, max 200 MB)
 *   addAudioInput({ assetId })          → StudioAudioInput                     mutation (an uploaded audio or video file, for a transcript)
 *   engines()                           → StudioEnginesOverview                query (shared/studio-engines.ts)
 *   engineInstall / engineCancelInstall / engineRemove / engineInstallModel / engineRemoveModel / engineStart / engineStop /
 *   engineSetLimits                     → void                                 mutations, owner only
 */
export const STUDIO_PROCEDURES = [
  "providers", "setKey", "clearKey", "testKey", "catalog", "addInput", "generate", "list", "get", "cancel", "remove", "setFavorite", "spend",
  "addAudioInput", "engines", "engineInstall", "engineCancelInstall", "engineRemove", "engineInstallModel", "engineRemoveModel", "engineStart", "engineStop", "engineSetLimits",
  "engineHfInspect", "engineHfPlan", "engineHfInstall", "engineHfTokenStatus", "engineHfTokenSet", "engineHfTokenClear",
] as const

/** A local or otherwise free model costs nothing. */
export const isStudioFree = (model: Partial<Pick<StudioModel, "free" | "price">>): boolean => model.free === true || model.price?.unit === "free"

export interface StudioCostQuery {
  count?: number
  duration?: number | null
  /** Characters of speech text. */
  chars?: number | null
  /** Seconds of audio given for a transcript. */
  audioSeconds?: number | null
  /** Use a price the owner has not confirmed (Студия's own ledger does; agents' guards do not). */
  allowUnverified?: boolean
}

/** The rough price of a request before it runs, from the model's price; null when the model has none or an input it needs is missing. */
export function estimateStudioCost(model: Partial<Pick<StudioModel, "free">> & Pick<StudioModel, "kind" | "price">, input: StudioCostQuery): number | null {
  if (isStudioFree(model)) return 0
  const price = model.price
  if (!price) return null
  if (price.unverified && !input.allowUnverified) return null
  const count = Math.max(1, input.count ?? 1)
  switch (price.unit) {
    case "free": return 0
    case "image": return price.usd * count
    case "request": return price.usd
    case "second": return input.duration ? price.usd * input.duration : null
    case "megapixel": return null
    case "kchars": return input.chars === null || input.chars === undefined ? null : (price.usd * input.chars) / 1000
    case "minute": return input.audioSeconds === null || input.audioSeconds === undefined ? null : (price.usd * input.audioSeconds) / 60
  }
}
