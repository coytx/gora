/**
 * What every speech adapter shares: the request/result types, the engine error, timeouts, HTTP failure
 * mapping, the language/prompt rules for recognition, and PCM16 stream alignment. The adapters
 * (`./openai-compatible`, and the ElevenLabs / Deepgram / Yandex / OmniVoice ones in `./engines`) sit on
 * top of this; `./engines` re-exports the public names so importers keep one entry point.
 */
import type { AsrEngine, TtsEngine } from "./settings"
import { tm } from "../i18n"
import { vocabularyPrompt } from "./vocabulary"

export type FetchLike = typeof fetch

export interface VoiceKeys {
  openai?: string
  groq?: string
  deepgram?: string
  elevenlabs?: string
  yandex?: string
  yandexFolderId?: string
}

export interface TranscribeRequest {
  audio: Buffer
  /** MIME type of the upload, e.g. audio/ogg, audio/mp4, audio/webm, audio/wav. */
  mimeType: string
  /** ISO 639-1 (default ru), or "auto" (detect) / "mixed" (ru+en code-switching). */
  language?: string
  vocabulary: string[]
}

export interface TranscribeResult {
  text: string
  language: string
  engine: AsrEngine
  model: string
}

/** opus = Ogg/Opus, mp3, pcm = raw s16le mono (24 kHz; Yandex 48 kHz — always see `sampleRate`), never split mid-sample. */
export type AudioFormat = "opus" | "mp3" | "pcm"

export interface SynthesizeRequest {
  text: string
  format: AudioFormat
  voice?: string | null
  speed: number
  instructions?: string | null
  /** For «emotive»: the Piper voice to finish in when generation falls behind (chosen by the caller from gender). */
  fallbackVoice?: string | null
}

export interface SynthesizeStream {
  engine: TtsEngine
  model: string
  voice: string
  contentType: string
  /** Set for raw PCM. */
  sampleRate?: number
  chunks: AsyncIterable<Uint8Array>
  /** Some or all of it was spoken by a stand-in voice: not worth caching under the asked one. */
  fellBack?: () => boolean
}

export const pcmType = (rate: number) => `audio/L16;rate=${rate};channels=1`
export const contentTypeOf = (format: AudioFormat, rate = 24_000) => format === "opus" ? "audio/ogg" : format === "pcm" ? pcmType(rate) : "audio/mpeg"

export class VoiceEngineError extends Error {
  constructor(readonly engine: string, readonly status: number, message: string) {
    super(message)
    this.name = "VoiceEngineError"
  }
}

const TIMEOUT_MS = 60_000

const EXT: Record<string, string> = {
  "audio/ogg": "ogg", "audio/opus": "ogg", "audio/webm": "webm", "audio/mp4": "m4a", "audio/m4a": "m4a", "audio/x-m4a": "m4a",
  "audio/aac": "aac", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/flac": "flac",
}
export const ACCEPTED_AUDIO_TYPES = Object.keys(EXT)
export const extensionOf = (mimeType: string) => EXT[mimeType.split(";")[0]!.trim().toLowerCase()] ?? "ogg"

export function withTimeout(signal?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("timeout")), TIMEOUT_MS)
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener("abort", onAbort, { once: true })
  return { signal: controller.signal, done: () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort) } }
}

export async function failure(engine: string, response: Response): Promise<VoiceEngineError> {
  const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300)
  const reason = response.status === 401 || response.status === 403 ? tm("srvVoice.errors.keyRejected") : response.status === 429 ? tm("srvVoice.errors.rateLimited") : body || response.statusText
  return new VoiceEngineError(engine, response.status, `${engine}: ${response.status} ${reason}`)
}

export const cleanText = (text: string) => text.replace(/[​-‍⁠﻿]/g, "").replace(/\s+/g, " ").trim()

export function audioBlob(request: TranscribeRequest) {
  const type = request.mimeType.split(";")[0]!.trim() || "audio/ogg"
  return { blob: new Blob([new Uint8Array(request.audio)], { type }), name: `audio.${extensionOf(type)}` }
}

export type LanguageMode = { kind: "fixed"; code: string } | { kind: "auto" } | { kind: "mixed" }

/** «ru-RU» → fixed ru; «auto» → detect; «mixed» → ru+en in one utterance. */
export function languageMode(value: string | undefined): LanguageMode {
  const v = (value ?? "ru").trim().toLowerCase()
  if (v === "auto" || v === "detect") return { kind: "auto" }
  if (v === "mixed" || v === "ru+en" || v === "en+ru") return { kind: "mixed" }
  return { kind: "fixed", code: baseLanguage(v) }
}

export const fallbackLanguage = (mode: LanguageMode) => (mode.kind === "fixed" ? mode.code : mode.kind === "mixed" ? "ru" : "und")

/**
 * The whisper prompt. Only Russian gets the owner's vocabulary (names and
 * terms in Cyrillic) — on English speech it would pull the decoder into
 * Russian. English gets a plain English prompt; mixed shows both scripts so
 * code-switching is kept as spoken.
 */
export function asrPrompt(mode: LanguageMode, vocabulary: string[], maxChars: number): string {
  if (mode.kind === "fixed" && mode.code === "ru") return vocabularyPrompt(vocabulary, maxChars)
  if (mode.kind === "fixed" && mode.code === "en") return "An English conversation, transcribed exactly as spoken, with correct punctuation."
  // No sample phrases or quotes here: whisper copies them into the transcript of short or unclear speech.
  // i18n-ignore: ASR prompt
  if (mode.kind === "mixed") return "Разговор на русском, иногда со словами на English. Пиши каждое слово на языке, на котором оно сказано, английские — латиницей."
  return ""
}

/** «ru-RU» → «ru». */
export const baseLanguage = (value: string | undefined) => (value ?? "ru").split(/[-_]/)[0]!.toLowerCase() || "ru"

const LANGUAGE_NAMES: Record<string, string> = { russian: "ru", english: "en", armenian: "hy", ukrainian: "uk", german: "de", french: "fr", spanish: "es" }
export function normalizeLanguage(value: string | undefined | null): string | null {
  if (!value) return null
  const lower = value.toLowerCase()
  return LANGUAGE_NAMES[lower] ?? (lower.length <= 3 ? lower : lower.slice(0, 2))
}

/** Re-chunks raw PCM16 so no chunk ends mid-sample (an odd byte is carried to the next chunk). */
export async function* alignPcm16(chunks: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
  let carry: Uint8Array | null = null
  for await (const chunk of chunks) {
    let bytes = chunk
    if (carry) {
      const joined = new Uint8Array(carry.length + chunk.length)
      joined.set(carry)
      joined.set(chunk, carry.length)
      bytes = joined
      carry = null
    }
    if (bytes.length % 2 === 1) {
      carry = bytes.slice(bytes.length - 1)
      bytes = bytes.subarray(0, bytes.length - 1)
    }
    if (bytes.length) yield bytes
  }
}

/** A response body as chunks; `done` (the timeout's) runs when the stream ends or is abandoned. */
export async function* bodyChunks(response: Response, done: () => void): AsyncIterable<Uint8Array> {
  try {
    if (!response.body) return
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) yield chunk
  } finally {
    done()
  }
}
