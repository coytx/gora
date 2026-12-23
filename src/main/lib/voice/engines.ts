/**
 * Speech engines and their dispatch. The OpenAI-shaped providers — OpenAI (gpt-4o-transcribe,
 * gpt-4o-mini-tts), Groq (whisper-large-v3) and the self-hosted speaches server (faster-whisper, Piper) —
 * are ONE adapter, `openAiCompatibleSpeech` (`./openai-compatible`). The genuinely different engines stay
 * their own: ASR ElevenLabs Scribe and Deepgram Nova-3; TTS ElevenLabs, Yandex SpeechKit and the «Живой
 * голос» OmniVoice sidecar. Every call is a plain HTTPS request with the key in a header; keys never reach
 * logs or errors. The shared plumbing is `./speech-shared`.
 */
import { tm } from "../i18n"
import type { Params } from "../../../shared/i18n"
import type { AsrEngine, TtsEngine, VoiceSettings } from "./settings"
import { isOpenAiCompatible, openAiCompatibleSpeech } from "./openai-compatible"
import {
  alignPcm16, audioBlob, bodyChunks, cleanText, contentTypeOf, failure, fallbackLanguage, languageMode, normalizeLanguage, pcmType, VoiceEngineError,
  withTimeout,
  type FetchLike, type SynthesizeRequest, type SynthesizeStream, type TranscribeRequest, type TranscribeResult, type VoiceKeys,
} from "./speech-shared"
import { emotiveGender, firstClauseSplit, omnivoiceDesign, parseSaySegments, splitSentences, stripSayTags, voiceSeed, type EmotiveEmotion } from "./emotive"

// What importers of the engines get from one place.
export { ACCEPTED_AUDIO_TYPES, alignPcm16, asrPrompt, baseLanguage, extensionOf, languageMode, VoiceEngineError } from "./speech-shared"
export type { AudioFormat, FetchLike, LanguageMode, SynthesizeRequest, SynthesizeStream, TranscribeRequest, TranscribeResult, VoiceKeys } from "./speech-shared"

export const DEFAULT_VOICES: Record<TtsEngine, string> = {
  elevenlabs: "EXAVITQu4vr4xnSDxMaL", // «Sarah», multilingual premade; any voice id works
  yandex: "alena",
  openai: "coral",
  local: "ru_RU-irina-medium",
  emotive: "emotive-female",
}

const MALE_VOICES = new Set<string>()

/** A catalog entry whose label is translated when it is read: the catalog is a constant, the language is not. */
function voiceItem(id: string, key: string, params?: Params, male = false): { id: string; label: string } {
  if (male) MALE_VOICES.add(id)
  return { id, get label(): string { return tm(key, params) } }
}

/** True for a catalog voice that is a male one (the gender of a lesson voice follows it). */
export const isMaleCatalogVoice = (id: string): boolean => MALE_VOICES.has(id)

export const VOICE_CATALOG: Record<TtsEngine, Array<{ id: string; label: string }>> = {
  elevenlabs: [
    voiceItem("EXAVITQu4vr4xnSDxMaL", "srvVoice.voice.female", { name: "Sarah" }),
    voiceItem("XrExE9yKIg1WjnnlVkGX", "srvVoice.voice.female", { name: "Matilda" }),
    voiceItem("pFZP5JQG7iQjIQuC4Bku", "srvVoice.voice.female", { name: "Lily" }),
    voiceItem("onwK4e9ZLuTAKqWW03F9", "srvVoice.voice.male", { name: "Daniel" }, true),
    voiceItem("JBFqnCBsd6RMkjVDRZzb", "srvVoice.voice.male", { name: "George" }, true),
    voiceItem("nPczCjzI2devNBz1zQrb", "srvVoice.voice.male", { name: "Brian" }, true),
  ],
  yandex: [
    voiceItem("alena", "srvVoice.voice.yandex.alena"), voiceItem("jane", "srvVoice.voice.yandex.jane"), voiceItem("marina", "srvVoice.voice.yandex.marina"),
    voiceItem("dasha", "srvVoice.voice.yandex.dasha"), voiceItem("julia", "srvVoice.voice.yandex.julia"), voiceItem("filipp", "srvVoice.voice.yandex.filipp", undefined, true),
    voiceItem("ermil", "srvVoice.voice.yandex.ermil", undefined, true), voiceItem("zahar", "srvVoice.voice.yandex.zahar", undefined, true), voiceItem("alexander", "srvVoice.voice.yandex.alexander", undefined, true),
    voiceItem("kirill", "srvVoice.voice.yandex.kirill", undefined, true), voiceItem("anton", "srvVoice.voice.yandex.anton", undefined, true),
  ],
  openai: ["coral", "nova", "shimmer", "sage", "alloy", "ash", "ballad", "echo", "fable", "onyx", "verse"].map((id) => ({ id, label: id })),
  local: [
    voiceItem("ru_RU-irina-medium", "srvVoice.voice.piperFemale", { name: "Irina" }), voiceItem("ru_RU-dmitri-medium", "srvVoice.voice.piperMale", { name: "Dmitri" }, true),
    voiceItem("ru_RU-denis-medium", "srvVoice.voice.piperMale", { name: "Denis" }, true), voiceItem("ru_RU-ruslan-medium", "srvVoice.voice.piperMale", { name: "Ruslan" }, true),
    // English practice: target phrases are read by a native voice.
    { id: "en_US-lessac-medium", label: "Lessac (Piper, English US)" }, { id: "en_GB-alan-medium", label: "Alan (Piper, English UK)" },
  ],
  // «Живой голос» (Chatterbox) — expressive, slower; opt-in. The picker shows the group as «Живой голос (медленнее, с эмоциями)».
  emotive: [
    voiceItem("emotive-female", "srvVoice.voice.emotiveFemale"),
    voiceItem("emotive-male", "srvVoice.voice.emotiveMale", undefined, true),
  ],
}

export async function transcribeWith(engine: AsrEngine, keys: VoiceKeys, settings: VoiceSettings, request: TranscribeRequest, fetchImpl: FetchLike = fetch, signal?: AbortSignal): Promise<TranscribeResult> {
  if (isOpenAiCompatible(engine)) return openAiCompatibleSpeech.transcribe(engine, keys, settings, request, fetchImpl, signal)
  switch (engine) {
    case "deepgram": {
      const mode = languageMode(request.language)
      const params = new URLSearchParams({ model: "nova-3", language: mode.kind === "fixed" ? mode.code : "multi", smart_format: "true", punctuate: "true" })
      for (const term of request.vocabulary.slice(0, 90)) params.append("keyterm", term)
      const t = withTimeout(signal)
      try {
        const response = await fetchImpl(`https://api.deepgram.com/v1/listen?${params}`, {
          method: "POST", headers: { Authorization: `Token ${keys.deepgram}`, "Content-Type": request.mimeType.split(";")[0]! }, body: new Uint8Array(request.audio), signal: t.signal,
        })
        if (!response.ok) throw await failure("deepgram", response)
        const data = (await response.json()) as { results?: { channels?: Array<{ detected_language?: string; alternatives?: Array<{ transcript?: string }> }> } }
        const channel = data.results?.channels?.[0]
        return { text: cleanText(channel?.alternatives?.[0]?.transcript ?? ""), language: normalizeLanguage(channel?.detected_language) ?? fallbackLanguage(mode), engine, model: "nova-3" }
      } finally {
        t.done()
      }
    }
    case "elevenlabs": {
      const form = new FormData()
      const { blob, name } = audioBlob(request)
      form.append("file", blob, name)
      form.append("model_id", "scribe_v1")
      const mode = languageMode(request.language)
      if (mode.kind === "fixed") form.append("language_code", mode.code)
      form.append("tag_audio_events", "false")
      const t = withTimeout(signal)
      try {
        const response = await fetchImpl("https://api.elevenlabs.io/v1/speech-to-text", {
          method: "POST", headers: { "xi-api-key": keys.elevenlabs ?? "" }, body: form, signal: t.signal,
        })
        if (!response.ok) throw await failure("elevenlabs", response)
        const data = (await response.json()) as { text?: string; language_code?: string }
        return { text: cleanText(data.text ?? ""), language: normalizeLanguage(data.language_code) ?? fallbackLanguage(mode), engine, model: "scribe_v1" }
      } finally {
        t.done()
      }
    }
  }
}

/**
 * Reads a (streamed) WAV: returns its real sample rate and the PCM16 payload
 * as it arrives, re-aligned. For engines that only serve WAV; rejects anything
 * but 16-bit mono PCM.
 */
export async function readWavPcm16(source: AsyncIterable<Uint8Array>): Promise<{ sampleRate: number; chunks: AsyncIterable<Uint8Array> }> {
  const iterator = source[Symbol.asyncIterator]()
  let head = new Uint8Array(0)
  let sampleRate = 0
  let dataStart = -1
  while (dataStart < 0) {
    const next = await iterator.next()
    if (next.done) throw new Error("WAV: нет блока данных") // i18n-ignore: technical decoder error
    const joined = new Uint8Array(head.length + next.value.length)
    joined.set(head)
    joined.set(next.value, head.length)
    head = joined
    if (head.length < 12) continue
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
    const tag = (at: number) => String.fromCharCode(head[at]!, head[at + 1]!, head[at + 2]!, head[at + 3]!)
    if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("WAV: неверный заголовок") // i18n-ignore: technical decoder error
    let at = 12
    while (at + 8 <= head.length) {
      const id = tag(at)
      const size = view.getUint32(at + 4, true)
      if (id === "fmt ") {
        if (at + 8 + 16 > head.length) break
        const format = view.getUint16(at + 8, true)
        const channels = view.getUint16(at + 10, true)
        sampleRate = view.getUint32(at + 12, true)
        const bits = view.getUint16(at + 22, true)
        if (format !== 1 || channels !== 1 || bits !== 16) throw new Error(`WAV: нужен PCM16 моно, пришло format=${format} channels=${channels} bits=${bits}`) // i18n-ignore: technical decoder error
      }
      if (id === "data") {
        dataStart = at + 8
        break
      }
      at += 8 + size + (size % 2)
    }
  }
  if (!sampleRate) throw new Error("WAV: нет блока fmt") // i18n-ignore: technical decoder error
  const rest = head.subarray(dataStart)
  const chunks = (async function* () {
    if (rest.length) yield rest
    while (true) {
      const next = await iterator.next()
      if (next.done) return
      yield next.value
    }
  })()
  return { sampleRate, chunks: alignPcm16(chunks) }
}

export async function synthesizeWith(engine: TtsEngine, keys: VoiceKeys, settings: VoiceSettings, request: SynthesizeRequest, fetchImpl: FetchLike = fetch, signal?: AbortSignal): Promise<SynthesizeStream> {
  const voice = request.voice || DEFAULT_VOICES[engine]
  // Only the expressive engine understands <say emotion> tags; everyone else speaks the plain text.
  if (engine !== "emotive") request = { ...request, text: stripSayTags(request.text) }
  if (engine === "emotive") return synthesizeEmotive(keys, settings, { ...request, voice }, fetchImpl, signal)
  const t = withTimeout(signal)
  try {
    if (isOpenAiCompatible(engine)) return await openAiCompatibleSpeech.synthesize(engine, keys, settings, { ...request, voice }, fetchImpl, t)
    switch (engine) {
      case "elevenlabs": {
        const model = settings.elevenLabsModel
        // PCM or MP3 (every plan streams those; opus comes back as MP3 — the header says so).
        const pcm = request.format === "pcm"
        const response = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}/stream?output_format=${pcm ? "pcm_24000" : "mp3_44100_128"}&optimize_streaming_latency=2`, {
          method: "POST",
          headers: { "xi-api-key": keys.elevenlabs ?? "", "Content-Type": "application/json", Accept: pcm ? "audio/pcm" : "audio/mpeg" },
          body: JSON.stringify({
            text: request.text, model_id: model, language_code: "ru",
            voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0.15, use_speaker_boost: true, speed: Math.min(1.2, Math.max(0.7, request.speed)) },
          }),
          signal: t.signal,
        })
        if (!response.ok) throw await failure(engine, response)
        return { engine, model, voice, contentType: pcm ? pcmType(24_000) : "audio/mpeg", ...(pcm ? { sampleRate: 24_000 } : {}), chunks: pcm ? alignPcm16(bodyChunks(response, t.done)) : bodyChunks(response, t.done) }
      }
      case "yandex": {
        const form = new URLSearchParams({
          text: request.text, lang: "ru-RU", voice, speed: String(Math.min(3, Math.max(0.1, request.speed))),
          format: request.format === "opus" ? "oggopus" : request.format === "pcm" ? "lpcm" : "mp3",
          ...(request.format === "pcm" ? { sampleRateHertz: "48000" } : {}),
          ...(keys.yandexFolderId ? { folderId: keys.yandexFolderId } : {}),
        })
        const response = await fetchImpl("https://tts.api.cloud.yandex.net/speech/v1/tts:synthesize", {
          method: "POST", headers: { Authorization: `Api-Key ${keys.yandex}`, "Content-Type": "application/x-www-form-urlencoded" }, body: form, signal: t.signal,
        })
        if (!response.ok) throw await failure(engine, response)
        return { engine, model: "speechkit-v1", voice, contentType: contentTypeOf(request.format, 48_000), ...(request.format === "pcm" ? { sampleRate: 48_000 } : {}), chunks: request.format === "pcm" ? alignPcm16(bodyChunks(response, t.done)) : bodyChunks(response, t.done) }
      }
    }
  } catch (error) {
    t.done()
    throw error
  }
}

/*
 * The guard of «Живой голос»: a stuck or far-behind sidecar (after days of uptime it took minutes per clause,
 * then sent no audio at all behind a 200) must not leave the reply silent. It is then skipped for a while.
 */
const EMOTIVE_LEAD_MS = 6_000
const EMOTIVE_SICK_MS = 5 * 60_000
/** Russian speech, to guess a sentence's audio length before there is any audio. */
const SPOKEN_CHARS_PER_SEC = 14
let emotiveSickUntil = 0
let emotiveAudioAt = 0

function emotiveSick(): boolean {
  if (!emotiveSickUntil) return false
  if (Date.now() < emotiveSickUntil) return true
  emotiveSickUntil = 0
  console.log("[voice] emotive engine: trying it again")
  return false
}

function markEmotiveSick(reason: string): void {
  if (!emotiveSickUntil) console.log(`[voice] emotive engine unhealthy (${reason}): Piper for the next ${EMOTIVE_SICK_MS / 60_000} min`)
  emotiveSickUntil = Date.now() + EMOTIVE_SICK_MS
}

/** Test hook. */
export function resetEmotiveHealth(): void {
  emotiveSickUntil = 0
  emotiveAudioAt = 0
}

/**
 * «Живой голос» (OmniVoice sidecar). Streams each sentence's PCM as it is produced. The owner wants
 * the WHOLE reply in this voice, so there is NO "fell behind" switch to Piper — sentences stream back
 * to back, and a slow voice (e.g. a user clone) simply pauses between sentences rather than changing
 * voice. Piper is used only on a HARD failure (sidecar error, or no audio within about 3× the
 * sentence's length — see the guard above), finishing the rest
 * of the reply so the user is never left with silence. num_step is 8 (≈ real time for built-in
 * voice-design on this CPU), nudged to 12 when the playback buffer already has > 2 s of headroom.
 */
async function synthesizeEmotive(keys: VoiceKeys, settings: VoiceSettings, request: SynthesizeRequest, fetchImpl: FetchLike, signal?: AbortSignal): Promise<SynthesizeStream> {
  const base = settings.emotiveUrl?.replace(/\/+$/, "")
  if (!base) throw new VoiceEngineError("emotive", 0, tm("srvVoice.errors.emotiveEngineNotConfigured"))
  const custom = Boolean(request.voice?.startsWith("clone-"))
  const design = omnivoiceDesign(request.voice)
  // A user clone sends its id (/clones/<id>.wav); a designed voice (the 4 named Russian voices +
  // emotive-*) sends its constant voice-design instruct; anything else falls back to gender. A fixed
  // per-voice seed keeps a design sounding like the same speaker every call.
  const voiceDescriptor = custom ? { voice_id: request.voice }
    : design ? { instruct: design, seed: voiceSeed(request.voice) }
    : { gender: emotiveGender(request.voice), seed: voiceSeed(request.voice) }
  const segs = parseSaySegments(request.text).flatMap((s) => splitSentences(s.text).map((text): { text: string; emotion: EmotiveEmotion } => ({ text, emotion: s.emotion })))
  // Speak a short lead clause of the first sentence first (synthesised at a low num_step) so first
  // sound lands under ~1 s; the rest follows sentence by sentence with the same seed+instruct.
  let hasLead = false
  if (segs.length) {
    const [lead, rest] = firstClauseSplit(segs[0]!.text)
    hasLead = Boolean(rest)
    if (rest) segs.splice(0, 1, { text: lead, emotion: segs[0]!.emotion }, { text: rest, emotion: segs[0]!.emotion })
  }
  const sampleRate = 24_000
  const piperText = (segments: { text: string }[]) => stripSayTags(segments.map((s) => s.text).join(" "))

  async function piperChunks(text: string): Promise<AsyncIterable<Uint8Array>> {
    const stream = await synthesizeWith("local", keys, settings, { text, format: "pcm", voice: request.fallbackVoice ?? null, speed: request.speed, instructions: null }, fetchImpl, signal)
    return stream.chunks
  }

  const skipped = emotiveSick()
  let usedPiper = skipped

  async function* run(): AsyncIterable<Uint8Array> {
    if (!segs.length) return
    if (skipped) { yield* await piperChunks(piperText(segs)); return }
    let playbackStart = 0
    let deliveredAudioSec = 0
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!
      // num_step: 6 for the very first (lead-clause) chunk so first sound is fast; 8 by default
      // afterward; 12 only when playback already has >2 s of buffered audio to absorb the extra time.
      // No fall-behind fallback — the whole reply stays in this voice.
      const buffered = playbackStart ? deliveredAudioSec - (Date.now() - playbackStart) / 1000 : 0
      const numStep = i === 0 ? 6 : buffered > 2 ? 12 : 8
      const t = withTimeout(signal)
      let segBytes = 0
      const hardFail = async function* (reason: string): AsyncIterable<Uint8Array> {
        // Finish the whole remaining reply in Piper so the user is never left with silence.
        usedPiper = true
        console.log(`[voice] emotive sentence ${i + 1} hard-failed (${reason}), finishing ${segs.length - i}/${segs.length} in Piper`)
        for await (const c of await piperChunks(piperText(segs.slice(i)))) yield c
      }
      // Another reply found the engine stuck meanwhile.
      if (i > 0 && emotiveSick()) { t.done(); usedPiper = true; yield* await piperChunks(piperText(segs.slice(i))); return }
      const guard = new AbortController()
      const limitMs = i === 0 && hasLead ? EMOTIVE_LEAD_MS : Math.max(EMOTIVE_LEAD_MS, (3_000 * seg.text.length) / SPOKEN_CHARS_PER_SEC)
      let waitedMs = 0
      // Only the time spent waiting for the engine counts, not the time the client takes to read.
      const awaitEngine = async <T>(step: () => Promise<T>): Promise<T> => {
        let armed = Date.now()
        let timer: ReturnType<typeof setTimeout>
        const check = () => {
          // Requests queue behind each other on the sidecar: while it still produces audio for one, the others' clock restarts.
          const left = emotiveAudioAt > armed ? emotiveAudioAt + limitMs - Date.now() : 0
          if (left > 0) { armed = emotiveAudioAt; timer = setTimeout(check, left) }
          else guard.abort(new Error(`too slow, over ${Math.round(limitMs / 1000)} s`))
        }
        timer = setTimeout(check, Math.max(limitMs, (3_000 * segBytes) / 2 / sampleRate) - waitedMs)
        try {
          return await step()
        } finally {
          clearTimeout(timer)
          waitedMs += Date.now() - armed
        }
      }
      try {
        const res = await awaitEngine(() => fetchImpl(`${base}/synthesize`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: seg.text, emotion: seg.emotion, language: "ru", num_step: numStep, ...voiceDescriptor }), signal: AbortSignal.any([t.signal, guard.signal]),
        }))
        if (!res.ok) { for await (const c of hardFail(String(res.status))) yield c; return }
        const body = alignPcm16(bodyChunks(res, () => {}))[Symbol.asyncIterator]()
        try {
          for (let next = await awaitEngine(() => body.next()); !next.done; next = await awaitEngine(() => body.next())) {
            emotiveAudioAt = Date.now()
            if (playbackStart === 0) playbackStart = emotiveAudioAt
            segBytes += next.value.length
            yield next.value
          }
        } finally {
          await body.return?.()
        }
        deliveredAudioSec += segBytes / 2 / sampleRate
      } catch (err) {
        if (signal?.aborted) throw err
        // Too slow: the rest goes to Piper, this sentence from its start (a repeated beginning beats a cut one).
        if (guard.signal.aborted) {
          const reason = (guard.signal.reason as Error).message
          markEmotiveSick(reason)
          for await (const c of hardFail(reason)) yield c
          return
        }
        // A hard failure part-way through a sentence: if nothing streamed yet, recover the rest in Piper.
        if (segBytes === 0) { for await (const c of hardFail(err instanceof Error ? err.message : String(err))) yield c; return }
        throw err
      } finally {
        t.done()
      }
    }
  }

  return { engine: skipped ? "local" : "emotive", model: skipped ? "piper" : "omnivoice", voice: request.voice || DEFAULT_VOICES.emotive, contentType: pcmType(sampleRate), sampleRate, chunks: run(), fellBack: () => usedPiper }
}
