/**
 * Студия: what an OpenRouter speech model takes, and the request that fits it. OpenRouter's speech endpoint passes each model's
 * own provider rules through: most need an explicit voice, few accept more than one response_format (mp3 + pcm, pcm + wav, or pcm
 * alone) and `speed` is a 400 where the model has no speed control. Every model's rules are published by
 * `GET /audio/speech/models` (`output_modalities[].supported_parameters`: a voice enum, a response_format enum, a speed range,
 * `instructions`). Where that is missing, a small data table keyed by model id prefix fills in, and what a 400 teaches is kept in
 * kv (see `LearnedSpeech`). This file never touches the network: the adapter sends the plan it builds.
 */
import { withStudioModelDefaults, type StudioErrorCode, type StudioModel, type StudioVoice } from "../../../../shared/studio"
import { StudioFailure } from "../errors"
import { asNumber, asString, isRecord, type Json } from "../http"
import { openRouterSpeechPrice } from "./audio-prices"
import type { StudioRequest } from "./types"

/** What the wire carries. `pcm` is raw 16-bit little-endian samples with no header. */
export type SpeechWire = "mp3" | "wav" | "pcm"
/** What the owner can choose: the formats Gora delivers (a model that cannot make one natively is converted on the server). */
export type SpeechTarget = "mp3" | "wav"

const WIRES: readonly SpeechWire[] = ["mp3", "wav", "pcm"]
const isWire = (value: string): value is SpeechWire => (WIRES as readonly string[]).includes(value)
/** OpenRouter's documented default for what its speech models make (`Other models: mp3, pcm`). */
const DEFAULT_WIRES: SpeechWire[] = ["mp3", "pcm"]
/** The documented PCM: 16-bit mono at 24 kHz (HeyGen differs, see the table). */
const DEFAULT_PCM_RATE = 24_000
const DEFAULT_TEXT_MAX = 4000

interface SpeechDefaults {
  /** Applies to every model id that starts with this. Later entries override earlier ones, so the specific go last. */
  prefix: string
  voices?: string[]
  voiceDefault?: string
  formats?: SpeechWire[]
  speed?: { min: number; max: number } | null
  instructions?: boolean
  /** Sample rate of this model's raw PCM when it is not 24 kHz (OpenRouter's docs: HeyGen is 44.1 kHz mono). */
  pcmRate?: number
  textMax?: number
}

/**
 * Facts the model metadata may leave out, from OpenRouter's TTS docs (2026-11-28): used only for a field the metadata did not
 * give, and for the whole model when `/audio/speech/models` could not be read.
 */
export const SPEECH_DEFAULTS: SpeechDefaults[] = [
  { prefix: "openai/", voices: ["alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"], voiceDefault: "alloy", speed: { min: 0.25, max: 4 } },
  { prefix: "openai/gpt-4o-mini-tts", instructions: true },
  { prefix: "hexgrad/kokoro", voices: ["af_heart", "af_bella", "af_nicole", "af_sarah", "af_sky", "am_adam", "am_michael", "bf_emma", "bm_george"], voiceDefault: "af_heart", speed: { min: 0.25, max: 4 } },
  { prefix: "google/gemini", formats: ["pcm", "wav"], instructions: true },
  { prefix: "heygen/", formats: ["pcm"], pcmRate: 44_100, textMax: 10_000 },
  { prefix: "bytedance-seed/seed-audio", speed: { min: 0.5, max: 2 }, textMax: 3000 },
  { prefix: "fish-audio/", speed: { min: 0.5, max: 2 }, instructions: true },
]

function defaultsFor(id: string): SpeechDefaults {
  return SPEECH_DEFAULTS.filter((entry) => id.startsWith(entry.prefix)).reduce<SpeechDefaults>((all, entry) => ({ ...all, ...entry, prefix: id }), { prefix: id })
}

/** Where a voice id says which language it speaks (data, first match wins; capture group 1 is the ISO 639-1 code). */
const VOICE_LANGUAGE: RegExp[] = [/^([a-z]{2})-[A-Z]{2}-/, /^(?:aura-2|flux)-.+-([a-z]{2})$/]
const voiceLanguage = (id: string): string | null => {
  for (const pattern of VOICE_LANGUAGE) {
    const match = pattern.exec(id)
    if (match) return match[1]!
  }
  return null
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map((item) => asString(item)).filter((item): item is string => item !== null) : [])

/** The `supported_parameters` of the speech modality of a `/audio/speech/models` entry, or null for any other shape. */
function speechParameters(raw: Json): Json | null {
  const list = Array.isArray(raw.output_modalities) ? raw.output_modalities : []
  for (const entry of list) {
    if (isRecord(entry) && entry.type === "speech" && isRecord(entry.supported_parameters)) return entry.supported_parameters
  }
  return null
}

/** A `:free` variant, or an entry whose listed prices are all zero, costs nothing. */
function isFreeEntry(id: string, pricing: unknown): boolean {
  if (id.endsWith(":free")) return true
  if (!isRecord(pricing)) return false
  const prompt = asNumber(pricing.prompt)
  const completion = asNumber(pricing.completion)
  return prompt === 0 && (completion === 0 || completion === null)
}

/** The speech `StudioModel` of one entry of `/audio/speech/models` (or, with less to go on, of `/models?output_modalities=speech`). */
export function mapSpeechModel(raw: Json, id: string, label: string, description: string | null): StudioModel {
  const params = speechParameters(raw)
  const table = defaultsFor(id)

  const voiceParam = params && isRecord(params.voice) ? params.voice : null
  const ids = voiceParam ? strings(voiceParam.values) : strings(raw.supported_voices)
  const known = ids.length ? ids : voiceParam ? [] : table.voices ?? []
  const voiceDefault = table.voiceDefault && (known.length === 0 || known.includes(table.voiceDefault)) ? table.voiceDefault : known[0] ?? null
  // The default goes first: a picker preselects the first voice.
  const ordered = voiceDefault && known.includes(voiceDefault) ? [voiceDefault, ...known.filter((voice) => voice !== voiceDefault)] : known
  const voices: StudioVoice[] = ordered.map((voice) => ({ id: voice, label: voice, language: voiceLanguage(voice) }))

  const formatParam = params && isRecord(params.response_format) ? params.response_format : null
  const wires = (formatParam ? strings(formatParam.values) : []).map((value) => value.toLowerCase()).filter(isWire)
  const nativeFormats = wires.length ? wires : table.formats ?? DEFAULT_WIRES

  // With the parameter block present, an absent parameter is an absent feature: sending it is how AssemblyAI answers 400.
  const speedParam = params && isRecord(params.speed) ? params.speed : null
  const min = speedParam ? asNumber(speedParam.min) : null
  const max = speedParam ? asNumber(speedParam.max) : null
  const speed = params ? (min !== null && max !== null && max > min ? { min, max } : null) : table.speed ?? null
  const instructions = params ? "instructions" in params : table.instructions ?? false

  return withStudioModelDefaults({
    provider: "openrouter", id, kind: "audio", label, description,
    audioKind: "speech", price: isFreeEntry(id, raw.pricing) ? { unit: "free", usd: 0 } : openRouterSpeechPrice(raw.pricing), voices, voiceDefault, nativeFormats,
    textMax: table.textMax ?? DEFAULT_TEXT_MAX, speed, instructions, formats: ["mp3", "wav"],
  })
}

// ---- what a refusal taught ----

/** What an earlier 400 taught about a model; each field only ever narrows what the metadata promised. */
export interface LearnedSpeech {
  formats?: SpeechWire[]
  speed?: false
  instructions?: false
}

export interface KvPort {
  get(key: string): string | null
  set(key: string, value: string | null): void
}

const learnedKey = (modelId: string): string => `studio.openrouter.speech.${modelId}`

export function readLearned(kv: KvPort | undefined, modelId: string): LearnedSpeech {
  let parsed: unknown = null
  try {
    const text = kv?.get(learnedKey(modelId))
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!isRecord(parsed)) return {}
  const formats = strings(parsed.formats).filter(isWire)
  return { ...(formats.length ? { formats } : {}), ...(parsed.speed === false ? { speed: false as const } : {}), ...(parsed.instructions === false ? { instructions: false as const } : {}) }
}

export function writeLearned(kv: KvPort | undefined, modelId: string, learned: LearnedSpeech): void {
  try {
    kv?.set(learnedKey(modelId), JSON.stringify(learned))
  } catch { /* what was learned is a convenience: the next request just learns it again */ }
}

export const mergeLearned = (a: LearnedSpeech, b: LearnedSpeech): LearnedSpeech => ({ ...a, ...b })

/** The model as it is known to behave: the catalog entry narrowed by what refusals taught. */
export function applyLearned(model: StudioModel, learned: LearnedSpeech): StudioModel {
  if (model.kind !== "audio" || model.audioKind !== "speech") return model
  return {
    ...model,
    nativeFormats: learned.formats ?? model.nativeFormats,
    speed: learned.speed === false ? null : model.speed,
    instructions: learned.instructions === false ? false : model.instructions,
  }
}

export interface SpeechRefusal {
  /** The model needs a voice. */
  voice?: true
  /** The formats the provider said it supports. */
  formats?: SpeechWire[]
  /** The format it refused (when it did not say what it supports). */
  rejectedFormat?: string
  speed?: true
  instructions?: true
}

/**
 * What a 400 from the speech endpoint says is wrong, or null when it names nothing known. The texts are the providers' own:
 *  «An explicit voice is required for this TTS provider.»
 *  «response_format "wav" is not supported by this provider. Supported: mp3, pcm.»
 *  «speed is not supported by AssemblyAI TTS; omit it or send 1.»
 */
export function parseSpeechRefusal(message: string): SpeechRefusal | null {
  const out: SpeechRefusal = {}
  if (/\bvoice\b[^.]*\b(is |are )?(required|missing|mandatory)\b|\b(requires?|needs?)\b[^.]*\bvoice\b/i.test(message)) out.voice = true
  const format = /response_format\s+["']?([a-z0-9]+)["']?\s+is\s+(?:not\s+supported|unsupported)/i.exec(message)
  if (format) {
    out.rejectedFormat = format[1]!.toLowerCase()
    const supported = /\bsupported\s*(?:formats?)?\s*:\s*([a-z0-9,\s/|]+)/i.exec(message)
    const list = (supported?.[1] ?? "").toLowerCase().split(/[\s,/|]+/).filter(isWire)
    if (list.length) out.formats = list
  }
  if (/\bspeed\b[^.;]*\b(?:not\s+supported|unsupported)\b|\b(?:not\s+supported|unsupported)\b[^.;]*\bspeed\b/i.test(message)) out.speed = true
  if (/\binstructions?\b[^.;]*\b(?:not\s+supported|unsupported)\b/i.test(message)) out.instructions = true
  return Object.keys(out).length ? out : null
}

/** The lesson of a refusal as a narrowing of the model; null when it teaches nothing (a voice cannot be learned, only sent). */
export function lessonOf(model: StudioModel, refusal: SpeechRefusal): LearnedSpeech | null {
  const lesson: LearnedSpeech = {}
  if (refusal.formats) lesson.formats = refusal.formats
  else if (refusal.rejectedFormat) {
    const rest = model.nativeFormats.filter(isWire).filter((format) => format !== refusal.rejectedFormat)
    if (rest.length > 0) lesson.formats = rest
  }
  if (refusal.speed) lesson.speed = false
  if (refusal.instructions) lesson.instructions = false
  return Object.keys(lesson).length ? lesson : null
}

/** The failure code a refusal deserves, so the owner reads a specific line; the provider's text stays as the message. */
export function refusalCode(refusal: SpeechRefusal): StudioErrorCode {
  if (refusal.voice) return "voice-required"
  if (refusal.rejectedFormat || refusal.formats) return "format-unsupported"
  if (refusal.speed) return "speed-unsupported"
  return "instructions-unsupported"
}

// ---- the request ----

export interface SpeechPlan {
  body: Record<string, unknown>
  /** What the request asks the provider for. */
  wire: SpeechWire
  /** What the owner asked for (and gets). */
  target: SpeechTarget
}

/**
 * The format asked of the provider for a wanted `target`. The target itself when the model makes it; otherwise a self-describing
 * one (wav, then mp3: no sample rate to guess), and raw pcm only when it is all the model has.
 */
export function chooseWire(native: readonly string[], target: SpeechTarget): SpeechWire {
  const available = native.filter(isWire)
  const have = available.length ? available : DEFAULT_WIRES
  if (have.includes(target)) return target
  return (["wav", "mp3", "pcm"] as const).find((format) => have.includes(format)) ?? "mp3"
}

/**
 * The body for POST /audio/speech. Always a valid voice (the owner's, else the model's default); a format the model makes;
 * `speed` only when the model has a speed control and the value is not the default 1; `instructions` only where taken.
 */
export function planSpeech(model: StudioModel, request: Pick<StudioRequest, "prompt" | "voice" | "speed" | "instructions" | "format">): SpeechPlan {
  const target: SpeechTarget = request.format === "wav" ? "wav" : "mp3"
  const wire = chooseWire(model.nativeFormats, target)
  const voice = request.voice ?? model.voiceDefault ?? model.voices[0]?.id ?? null
  const speed = request.speed !== null && model.speed && request.speed !== 1 ? request.speed : null
  const instructions = model.instructions ? request.instructions?.trim() || null : null
  return {
    wire, target,
    body: {
      model: model.id, input: request.prompt, response_format: wire,
      ...(voice ? { voice } : {}),
      ...(speed !== null ? { speed } : {}),
      ...(instructions ? { instructions } : {}),
    },
  }
}

export const sameBody = (a: SpeechPlan, b: SpeechPlan): boolean => JSON.stringify(a.body) === JSON.stringify(b.body)

/** What the provider's bytes really are: the content tells (a provider that ignored response_format is believed over the request). */
export function wireOfBytes(bytes: Buffer, contentType: string | null, requested: SpeechWire): SpeechWire {
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE") return "wav"
  if (bytes.length >= 3 && bytes.toString("latin1", 0, 3) === "ID3") return "mp3"
  // A frame sync (0xFFEx) also opens a stretch of raw samples (-1 is 0xFFFF): it only counts when raw pcm was not what was asked for.
  if (requested !== "pcm" && bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return "mp3"
  const type = (contentType ?? "").toLowerCase()
  if (/mpeg|mp3/.test(type)) return "mp3"
  if (/wav/.test(type)) return "wav"
  return requested
}

/** Sample rate and channels of raw PCM: from the content type when the provider says (`audio/pcm;rate=24000`), else the documented ones. */
export function pcmFormatOf(modelId: string, contentType: string | null): { rate: number; channels: number } {
  const rate = Number(/rate=(\d{4,6})/i.exec(contentType ?? "")?.[1])
  const channels = Number(/channels=(\d)/i.exec(contentType ?? "")?.[1])
  return { rate: Number.isFinite(rate) && rate > 0 ? rate : defaultsFor(modelId).pcmRate ?? DEFAULT_PCM_RATE, channels: Number.isFinite(channels) && channels > 0 ? channels : 1 }
}

/** A refusal made into the failure the runner stores: a specific code, the provider's text kept. */
export function refusedFailure(failure: StudioFailure, refusal: SpeechRefusal): StudioFailure {
  return new StudioFailure(refusalCode(refusal), failure.message, failure.retryAfterMs)
}
