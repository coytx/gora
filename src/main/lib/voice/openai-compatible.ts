/**
 * `openAiCompatibleSpeech`: ONE adapter for every provider that speaks the OpenAI audio API —
 * `POST {base}/audio/transcriptions` (multipart) and `POST {base}/audio/speech` (JSON). The providers
 * are OpenAI, Groq and the self-hosted speaches / faster-whisper / Piper server (the deployment's
 * `gora-speech`). Each is a row of `PROVIDERS` — base URL, key, models and the few quirks that differ;
 * the request building, timeouts, error mapping and PCM streaming exist once.
 *
 * Not here, because they are not OpenAI-shaped: ElevenLabs, Deepgram, Yandex SpeechKit and the
 * OmniVoice sidecar (`./engines`), and phoneme scoring (`./pronunciation`).
 *
 * Provider ids double as engine ids in the settings and on the wire (`asrEngine`, `X-Voice-Engine`,
 * `/voice/status`): the order of fallback between providers and engines is one list, so a saved
 * `groq` or `local` keeps meaning exactly what it did.
 */
import type { AsrEngine, TtsEngine, VoiceSettings } from "./settings"
import { tm } from "../i18n"
import {
  alignPcm16, asrPrompt, audioBlob, bodyChunks, cleanText, contentTypeOf, failure, fallbackLanguage, languageMode, normalizeLanguage, VoiceEngineError,
  withTimeout,
  type AudioFormat, type FetchLike, type SynthesizeRequest, type SynthesizeStream, type TranscribeRequest, type TranscribeResult, type VoiceKeys,
} from "./speech-shared"
import { transcribeTiny } from "./tinyasr"

export type OpenAiCompatibleProvider = Extract<AsrEngine, "openai" | "groq" | "local">
const OPENAI_COMPATIBLE_PROVIDERS: readonly OpenAiCompatibleProvider[] = ["openai", "groq", "local"]
export type OpenAiCompatibleTtsProvider = Extract<TtsEngine, OpenAiCompatibleProvider>

export const isOpenAiCompatible = <E extends string>(engine: E): engine is Extract<E, OpenAiCompatibleProvider> =>
  (OPENAI_COMPATIBLE_PROVIDERS as readonly string[]).includes(engine)

export const DEFAULT_OPENAI_TTS_INSTRUCTIONS =
  // i18n-ignore: style instruction sent to the speech model
  "Говори по-русски естественно и тепло, как живой ассистент: спокойный темп, правильные ударения, без американского акцента, короткие паузы между фразами."

const DEFAULT_LOCAL_ASR_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2"
const DEFAULT_LOCAL_TTS_MODEL = "speaches-ai/piper-ru_RU-irina-medium"
/** A Piper catalog voice id; speaches serves each as its own model (`voice` is ignored there). */
const PIPER_VOICE = /^[a-z]{2}_[A-Z]{2}-[a-z0-9_]+-(?:x_low|low|medium|high)$/

interface ProviderSpec {
  /** Root of the audio API (…/v1); null while the provider has no address (self-hosted, not configured). */
  baseUrl: (settings: VoiceSettings) => string | null
  /** The key that authenticates it; null = an open server. */
  key: "openai" | "groq" | null
  asr: {
    model: (settings: VoiceSettings) => string
    /** Prompt budget: whisper takes 224 tokens (~450 Cyrillic chars), gpt-4o-transcribe more. */
    promptChars: number
    /** speaches/faster-whisper: trim silence with VAD, and re-decode a repeated-token hallucination without the prompt. */
    selfHosted: boolean
  }
  /** null: the provider is recognition-only here. */
  tts: null | {
    model: (settings: VoiceSettings, voice: string) => string
    /** Formats the provider cannot serve, refused up front (400) with this message (a language-pack key). */
    refuses: Partial<Record<AudioFormat, string>>
    /** Takes style instructions (gpt-4o-mini-tts). */
    instructions: boolean
  }
}

const trimmed = (url: string) => url.replace(/\/+$/, "")

const PROVIDERS: Record<OpenAiCompatibleProvider, ProviderSpec> = {
  openai: {
    baseUrl: () => "https://api.openai.com/v1",
    key: "openai",
    asr: { model: () => "gpt-4o-transcribe", promptChars: 900, selfHosted: false },
    tts: { model: () => "gpt-4o-mini-tts", refuses: {}, instructions: true },
  },
  groq: {
    baseUrl: () => "https://api.groq.com/openai/v1",
    key: "groq",
    asr: { model: () => "whisper-large-v3", promptChars: 420, selfHosted: false },
    tts: null,
  },
  local: {
    baseUrl: (settings) => (settings.localUrl ? `${trimmed(settings.localUrl)}/v1` : null),
    key: null,
    asr: { model: (settings) => settings.localAsrModel ?? DEFAULT_LOCAL_ASR_MODEL, promptChars: 420, selfHosted: true },
    tts: {
      model: (settings, voice) => (PIPER_VOICE.test(voice) ? `speaches-ai/piper-${voice}` : settings.localTtsModel ?? DEFAULT_LOCAL_TTS_MODEL),
      // speaches serves mp3/flac/wav/pcm, not opus — refuse up front (400) instead of letting the downstream 422
      // surface mid-stream after the headers are sent (which closed the socket with a timeout).
      refuses: { opus: "srvVoice.errors.localOpus" },
      instructions: false,
    },
  },
}

function endpointOf(provider: OpenAiCompatibleProvider, settings: VoiceSettings): string {
  const base = PROVIDERS[provider].baseUrl(settings)
  if (!base) throw new VoiceEngineError(provider, 0, `${provider}: ${tm("srvVoice.errors.speechUrlMissing")}`)
  return base
}

const authOf = (provider: OpenAiCompatibleProvider, keys: VoiceKeys): Record<string, string> => {
  const key = PROVIDERS[provider].key
  const value = key ? keys[key] : undefined
  return value ? { Authorization: `Bearer ${value}` } : {}
}

/** A whisper hallucination: one char repeated 16+ times («Даааа…»), or a token repeated 6+ in a row. */
function looksHallucinated(text: string): boolean {
  const t = (text ?? "").trim()
  if (!t) return false
  if (/(.)\1{15,}/u.test(t)) return true
  const w = t.toLowerCase().split(/\s+/)
  let run = 1
  for (let i = 1; i < w.length; i++) { if (w[i] && w[i] === w[i - 1]) { if (++run >= 6) return true } else run = 1 }
  return false
}

/** Is the provider usable for recognition (`asr`) or synthesis (`tts`): its key is set, or — self-hosted — its address. */
function configured(provider: OpenAiCompatibleProvider, keys: VoiceKeys, settings: VoiceSettings, kind: "asr" | "tts"): boolean {
  const spec = PROVIDERS[provider]
  if (kind === "tts" && !spec.tts) return false
  return spec.key ? Boolean(keys[spec.key]) : Boolean(spec.baseUrl(settings))
}

/** The deployment's Russian recogniser (deploy/gigaam); null = not deployed. */
const russianAsrUrl = (env: NodeJS.ProcessEnv = process.env) => (env.GORA_VOICE_RU_ASR_URL?.match(/^https?:\/\//) ? trimmed(env.GORA_VOICE_RU_ASR_URL) : null)
const RUSSIAN_ASR_TIMEOUT_MS = 20_000

/**
 * The second try for Russian, when TinyASR heard nothing (a lone «Да» is its weak place): GigaAM hears those, ~0.3 s a
 * phrase. Null when it is not deployed, is down or heard nothing: whisper then takes the recording, so a sidecar can
 * never lose an utterance.
 */
async function transcribeRussian(blob: Blob, name: string, fetchImpl: FetchLike, signal?: AbortSignal): Promise<TranscribeResult | null> {
  const base = russianAsrUrl()
  if (!base) return null
  try {
    const form = new FormData()
    form.append("file", blob, name)
    const limit = AbortSignal.timeout(RUSSIAN_ASR_TIMEOUT_MS)
    const response = await fetchImpl(`${base}/v1/audio/transcriptions`, { method: "POST", body: form, signal: signal ? AbortSignal.any([signal, limit]) : limit })
    if (!response.ok) throw new Error(String(response.status))
    const text = cleanText(((await response.json()) as { text?: string }).text ?? "")
    return text ? { text, language: "ru", engine: "local", model: "gigaam-v3" } : null
  } catch (error) {
    if (signal?.aborted) throw error
    console.log(`[voice] Russian ASR unavailable, using whisper: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

async function transcribe(provider: OpenAiCompatibleProvider, keys: VoiceKeys, settings: VoiceSettings, request: TranscribeRequest, fetchImpl: FetchLike, signal?: AbortSignal): Promise<TranscribeResult> {
  const spec = PROVIDERS[provider]
  const base = endpointOf(provider, settings)
  const model = spec.asr.model(settings)
  const { blob, name } = audioBlob(request)
  const mode = languageMode(request.language)
  if (provider === "local") {
    const fast = await transcribeTiny({ blob, name, language: request.language, vocabulary: request.vocabulary }, fetchImpl, signal)
      ?? (mode.kind === "fixed" && mode.code === "ru" ? await transcribeRussian(blob, name, fetchImpl, signal) : null)
    if (fast) return fast
  }
  const post = async (promptText: string): Promise<{ text?: string; language?: string }> => {
    const form = new FormData()
    form.append("file", blob, name)
    form.append("model", model)
    // auto / mixed: no language → whisper detects it per request.
    if (mode.kind === "fixed") form.append("language", mode.code)
    if (promptText) form.append("prompt", promptText)
    form.append("response_format", "json")
    form.append("temperature", "0")
    // speaches/faster-whisper only: trim leading/trailing silence before decoding (VAD) to cut latency.
    if (spec.asr.selfHosted) form.append("vad_filter", "true")
    const t = withTimeout(signal)
    try {
      const response = await fetchImpl(`${base}/audio/transcriptions`, { method: "POST", headers: authOf(provider, keys), body: form, signal: t.signal })
      if (!response.ok) throw await failure(provider, response)
      return (await response.json()) as { text?: string; language?: string }
    } finally {
      t.done()
    }
  }
  let data = await post(asrPrompt(mode, request.vocabulary, spec.asr.promptChars))
  // Hallucination guard: a vocab prompt on a short/near-silent clip can make faster-whisper repeat a
  // token forever («Да, конечно» → «Даааа…»). Re-decode once WITHOUT the prompt (stable); keep it if better.
  if (spec.asr.selfHosted && looksHallucinated(data.text ?? "")) {
    console.log(`[voice] ASR hallucination guard: re-decoding without prompt (was ${(data.text ?? "").length} chars)`)
    try {
      const retry = await post("")
      if (!looksHallucinated(retry.text ?? "") || (retry.text ?? "").length < (data.text ?? "").length) data = retry
    } catch { /* keep the first result on retry failure */ }
  }
  return { text: cleanText(data.text ?? ""), language: normalizeLanguage(data.language) ?? fallbackLanguage(mode), engine: provider, model }
}

/**
 * Word-level timestamps for one WAV slice (`verbose_json`, no VAD) — what the streaming decode's
 * LocalAgreement needs. The same endpoint, key and model as `transcribe`; the caller owns the loop.
 */
async function transcribeWords(
  provider: OpenAiCompatibleProvider, keys: VoiceKeys, settings: VoiceSettings,
  input: { wav: Uint8Array; language: string | null; prompt: string },
  fetchImpl: FetchLike = fetch,
): Promise<{ words?: Array<{ word: string; start: number; end: number }>; text?: string }> {
  const form = new FormData()
  form.append("file", new Blob([new Uint8Array(input.wav)], { type: "audio/wav" }), "a.wav")
  form.append("model", PROVIDERS[provider].asr.model(settings))
  if (input.language) form.append("language", input.language)
  if (input.prompt) form.append("prompt", input.prompt)
  form.append("response_format", "verbose_json")
  form.append("timestamp_granularities[]", "word")
  form.append("vad_filter", "false")
  const headers = authOf(provider, keys)
  const res = await fetchImpl(`${endpointOf(provider, settings)}/audio/transcriptions`, { method: "POST", body: form, ...(Object.keys(headers).length ? { headers } : {}) })
  if (!res.ok) throw new Error(`asr ${res.status}`)
  return (await res.json()) as { words?: Array<{ word: string; start: number; end: number }>; text?: string }
}

/**
 * Streams speech. PCM comes back as raw 24 kHz s16le, sample-aligned (speaches resamples every voice to
 * 24 kHz — measured on the server: Piper irina WAV fmt = 24000): streaming keeps first sound ~0.2 s, WAV
 * would be unstreamed (~0.8 s), and an odd-length write shifts every following sample on Android AudioTrack.
 * `timeout.done` runs when the stream ends (the caller already closes it if this throws).
 */
async function synthesize(
  provider: OpenAiCompatibleTtsProvider, keys: VoiceKeys, settings: VoiceSettings, request: SynthesizeRequest & { voice: string },
  fetchImpl: FetchLike, timeout: { signal: AbortSignal; done: () => void },
): Promise<SynthesizeStream> {
  const tts = PROVIDERS[provider].tts!
  const base = endpointOf(provider, settings)
  const refused = tts.refuses[request.format]
  if (refused) throw new VoiceEngineError(provider, 400, tm(refused))
  const { voice } = request
  const model = tts.model(settings, voice)
  const response = await fetchImpl(`${base}/audio/speech`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authOf(provider, keys) },
    body: JSON.stringify({
      model, voice, input: request.text, speed: request.speed, response_format: request.format,
      ...(tts.instructions ? { instructions: request.instructions || DEFAULT_OPENAI_TTS_INSTRUCTIONS } : {}),
    }),
    signal: timeout.signal,
  })
  if (!response.ok) throw await failure(provider, response)
  const pcm = request.format === "pcm"
  return {
    engine: provider, model, voice, contentType: contentTypeOf(request.format), ...(pcm ? { sampleRate: 24_000 } : {}),
    chunks: pcm ? alignPcm16(bodyChunks(response, timeout.done)) : bodyChunks(response, timeout.done),
  }
}

export const openAiCompatibleSpeech = { configured, transcribe, transcribeWords, synthesize }
