/**
 * Voice service: picks the engine (settings or the best available), biases
 * recognition with the owner's vocabulary, makes replies speakable, falls
 * back to the next engine on failure and caches repeated phrases.
 */
import { createHash } from "node:crypto"
import type Database from "better-sqlite3"
import { getSqlite } from "../db"
import { demoBlockedFetch, isDemoMode } from "../demo"
import { getProviderCredentialService } from "../provider-credentials"
import { tm } from "../i18n"
import {
  synthesizeWith,
  transcribeWith,
  isMaleCatalogVoice,
  VoiceEngineError,
  type AudioFormat,
  type FetchLike,
  type SynthesizeStream,
  type TranscribeResult,
  type VoiceKeys,
} from "./engines"
import { isOpenAiCompatible, openAiCompatibleSpeech } from "./openai-compatible"
import { readVoiceSettings as readStoredVoiceSettings, withDeploymentDefaults, type AsrEngine, type TtsEngine, type VoiceSettings } from "./settings"
import { toSpeakable } from "./speakable"
import { tinyAsrUrl } from "./tinyasr"
import { applyAliases, buildVocabulary, listUserVocabulary } from "./vocabulary"
import { calibrateWithNative, mergePartial, scorePronunciation, type PronunciationResult } from "./pronunciation"
import { recordAttempt, rememberAttempt, reserveAttempt } from "./pronunciation-log"
import { classifyAttempt, cleanHeard, phoneSimilarity, type AttemptDecision } from "./pronunciation-attempt"
import { lessonLanguageOf, lessonTargets, noteLessonUtterance, readLesson } from "./english-lesson"
import { bareId, cloneCount, deleteClone as dbDeleteClone, getClone, insertClone, listClones as dbListClones, MAX_CLONES, newCloneId, renameClone as dbRenameClone, type VoiceClone } from "./clones"
import { emotiveGender, voiceUsesOmnivoice } from "./emotive"
import { voiceSegments, type VoiceSegment } from "../../../shared/device-context"
import { lessonLanguage, lessonVoice } from "../../../shared/lesson-languages"

/** A transcribe's attempt decision; "pending" while an async one is still being scored. */
export type TranscribeAttempt = Omit<AttemptDecision, "kind"> & { kind: AttemptDecision["kind"] | "pending"; target: string | null; previous: string | null }

export interface CloneQuality { ok: boolean; snrDb: number; issues: string[] }

/** POST JSON to the «Живой голос» sidecar (clone prepare/delete). */
async function emotivePost(emotiveUrl: string | null, path: string, body: unknown, fetchImpl: FetchLike = fetch): Promise<Record<string, unknown>> {
  if (!emotiveUrl) throw new VoiceUnavailableError(tm("srvVoice.errors.emotiveNotConfigured"))
  const res = await fetchImpl(`${emotiveUrl.replace(/\/+$/, "")}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  if (!res.ok) throw new VoiceEngineError("emotive", res.status, tm("srvVoice.errors.emotiveUnavailable", { status: res.status }))
  return (await res.json()) as Record<string, unknown>
}

const readVoiceSettings = (sqlite: Database.Database) => withDeploymentDefaults(readStoredVoiceSettings(sqlite))

/** The Piper voice «emotive» finishes in on a HARD failure. A named Russian voice (ru_RU-*) falls back
 * to its OWN Piper voice so the swap is invisible; otherwise pick a Piper voice by gender. */
function emotiveFallbackVoice(voice: string | null | undefined, sqlite: Database.Database): string {
  if (voice && /^ru_RU-[a-z]+-medium$/.test(voice)) return voice
  const gender = voice?.startsWith("clone-") ? (getClone(sqlite, voice)?.gender ?? "female") : emotiveGender(voice)
  return gender === "male" ? "ru_RU-dmitri-medium" : "ru_RU-irina-medium"
}

/** The owner's voice gender: a lesson language speaks in a voice of the same gender. */
function voiceGender(voice: string | null | undefined, sqlite: Database.Database): "male" | "female" {
  if (!voice) return "female"
  if (voice.startsWith("clone-")) return getClone(sqlite, voice)?.gender ?? "female"
  return isMaleCatalogVoice(voice) ? "male" : emotiveGender(voice)
}

/** Linear PCM16 resampling across chunk boundaries (a 48 kHz engine inside a 24 kHz reply). */
async function* resamplePcm16(chunks: AsyncIterable<Uint8Array>, from: number, to: number): AsyncIterable<Uint8Array> {
  if (from === to) { yield* chunks; return }
  const step = from / to
  let carry = new Int16Array(0)
  let t = 0
  for await (const chunk of chunks) {
    const even = chunk.byteLength - (chunk.byteLength % 2)
    const view = new Int16Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + even))
    const src = new Int16Array(carry.length + view.length)
    src.set(carry)
    src.set(view, carry.length)
    const out: number[] = []
    while (t + 1 < src.length) {
      const i = Math.floor(t)
      const f = t - i
      out.push(Math.round(src[i]! * (1 - f) + src[i + 1]! * f))
      t += step
    }
    const keep = Math.min(Math.floor(t), Math.max(0, src.length - 1))
    carry = src.slice(keep)
    t -= keep
    if (out.length) yield new Uint8Array(Int16Array.from(out).buffer)
  }
}

/** Best Russian quality first (WER / naturalness), then cost and latency. */
export const ASR_PREFERENCE: AsrEngine[] = ["openai", "elevenlabs", "deepgram", "groq", "local"]
// «emotive» (Живой голос) is last so "auto" never picks the slow expressive engine — it's opt-in only.
export const TTS_PREFERENCE: TtsEngine[] = ["elevenlabs", "yandex", "openai", "local", "emotive"]

export const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024
export const MAX_SYNTHESIZE_CHARS = 4000

export async function resolveVoiceKeys(env: NodeJS.ProcessEnv = process.env): Promise<VoiceKeys> {
  // Demo mode: no speech provider is configured (not even from the launching shell's env).
  if (isDemoMode()) return {}
  let stored: Awaited<ReturnType<ReturnType<typeof getProviderCredentialService>["getSecrets"]>> = {}
  try {
    stored = await getProviderCredentialService().getSecrets()
  } catch {
    // No credential store (tests, early startup): env only.
  }
  const voice = stored.voice ?? {}
  const pick = (...values: Array<string | undefined>) => values.map((v) => v?.trim()).find(Boolean)
  const codexOpenAi = stored.codexApiKey?.startsWith("sk-") ? stored.codexApiKey : undefined
  return {
    openai: pick(voice.openai, env.OPENAI_API_KEY, codexOpenAi),
    groq: pick(voice.groq, env.GROQ_API_KEY),
    deepgram: pick(voice.deepgram, env.DEEPGRAM_API_KEY),
    elevenlabs: pick(voice.elevenlabs, env.ELEVENLABS_API_KEY, env.XI_API_KEY),
    yandex: pick(voice.yandex, env.YANDEX_SPEECHKIT_API_KEY, env.YC_API_KEY),
    yandexFolderId: pick(voice.yandexFolderId, env.YANDEX_FOLDER_ID),
  }
}

/** An engine is usable when its key is set; the OpenAI-compatible providers know their own (key, or the self-hosted address). */
const hasAsr = (engine: AsrEngine, keys: VoiceKeys, settings: VoiceSettings) =>
  isOpenAiCompatible(engine) ? openAiCompatibleSpeech.configured(engine, keys, settings, "asr") : Boolean(keys[engine])
const hasTts = (engine: TtsEngine, keys: VoiceKeys, settings: VoiceSettings) => {
  if (engine === "emotive") return Boolean(settings.emotiveUrl) // the «Живой голос» sidecar
  return isOpenAiCompatible(engine) ? openAiCompatibleSpeech.configured(engine, keys, settings, "tts") : Boolean(keys[engine])
}

/** The engines to try, in order: the chosen one first, then the rest that are configured. */
export function asrOrder(settings: VoiceSettings, keys: VoiceKeys): AsrEngine[] {
  const available = ASR_PREFERENCE.filter((engine) => hasAsr(engine, keys, settings))
  // TinyASR answers in tens of milliseconds on the owner's own server: with it nothing has to go to a paid service.
  if (settings.asrEngine === "auto") return tinyAsrUrl() && available.includes("local") ? ["local", ...available.filter((e) => e !== "local")] : available
  return available.includes(settings.asrEngine) ? [settings.asrEngine, ...available.filter((e) => e !== settings.asrEngine)] : available
}

export function ttsOrder(settings: VoiceSettings, keys: VoiceKeys): TtsEngine[] {
  const available = TTS_PREFERENCE.filter((engine) => hasTts(engine, keys, settings))
  if (settings.ttsEngine === "auto") return available
  return available.includes(settings.ttsEngine) ? [settings.ttsEngine, ...available.filter((e) => e !== settings.ttsEngine)] : available
}

export function voiceStatus(settings: VoiceSettings, keys: VoiceKeys) {
  return {
    asr: ASR_PREFERENCE.map((engine) => ({ engine, configured: hasAsr(engine, keys, settings) })),
    tts: TTS_PREFERENCE.map((engine) => ({ engine, configured: hasTts(engine, keys, settings) })),
    activeAsr: asrOrder(settings, keys)[0] ?? null,
    activeTts: ttsOrder(settings, keys)[0] ?? null,
  }
}

export class VoiceUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "VoiceUnavailableError"
  }
}

type CachedAudio = { contentType: string; sampleRate?: number; engine: TtsEngine; voice: string; model: string; audio: Buffer }

/** In-memory phrase cache (short replies, confirmations, previews). */
class PhraseCache {
  #entries = new Map<string, CachedAudio>()
  #bytes = 0
  constructor(private readonly maxBytes = 48 * 1024 * 1024, private readonly maxEntryBytes = 2 * 1024 * 1024) {}
  get(key: string) {
    const entry = this.#entries.get(key)
    if (!entry) return null
    this.#entries.delete(key)
    this.#entries.set(key, entry)
    return entry
  }
  set(key: string, entry: CachedAudio) {
    if (entry.audio.length > this.maxEntryBytes) return
    const old = this.#entries.get(key)
    if (old) { this.#bytes -= old.audio.length; this.#entries.delete(key) }
    this.#entries.set(key, entry)
    this.#bytes += entry.audio.length
    for (const [k, v] of this.#entries) {
      if (this.#bytes <= this.maxBytes) break
      this.#entries.delete(k)
      this.#bytes -= v.audio.length
    }
  }
  clear() { this.#entries.clear(); this.#bytes = 0 }
}

export interface VoiceServiceDeps {
  sqlite: () => Database.Database
  keys?: () => Promise<VoiceKeys>
  fetch?: FetchLike
  log?: (message: string) => void
}

export interface SynthesizeOutput extends Omit<SynthesizeStream, "chunks"> {
  chunks: AsyncIterable<Uint8Array>
  cached: boolean
  text: string
}

export function createVoiceService(deps: VoiceServiceDeps) {
  const keysOf = deps.keys ?? (() => resolveVoiceKeys())
  const fetchImpl = deps.fetch ?? fetch
  const log = deps.log ?? ((message: string) => console.log(message))
  const cache = new PhraseCache()
  /** A native voice's scoring of a lesson phrase (the recognizer's blind spots), per espeak voice + phrase. */
  const nativeScores = new Map<string, Promise<PronunciationResult | null>>()
  /** Async transcribes being scored, by pronunciationId. */
  const asyncResults = new Map<string, { at: number; job: Promise<unknown> }>()

  return {
    settings: () => readVoiceSettings(deps.sqlite()),
    clearCache: () => cache.clear(),

    /** «Свой голос» clones (list for the picker). */
    listClones: () => dbListClones(deps.sqlite()),
    renameClone(id: string, name: string): VoiceClone {
      const clone = dbRenameClone(deps.sqlite(), id, name)
      if (!clone) throw new VoiceUnavailableError(tm("srvVoice.errors.voiceNotFound"))
      cache.clear()
      return clone
    },
    async deleteClone(id: string): Promise<{ deleted: boolean }> {
      const deleted = dbDeleteClone(deps.sqlite(), id)
      cache.clear()
      try { await emotivePost(readVoiceSettings(deps.sqlite()).emotiveUrl, "/clone/delete", { id: bareId(id) }, fetchImpl) } catch { /* file cleanup best-effort */ }
      return { deleted }
    },
    /** Validate a reference without saving (the phone's pre-check). */
    async checkClone(audio: Buffer): Promise<{ durationSec: number; quality: CloneQuality }> {
      const emotiveUrl = readVoiceSettings(deps.sqlite()).emotiveUrl
      const r = await emotivePost(emotiveUrl, "/clone/prepare", { id: "check", audio_b64: audio.toString("base64"), persist: false }, fetchImpl)
      return { durationSec: Number(r.durationSec ?? 0), quality: (r.quality as CloneQuality) ?? { ok: false, snrDb: 0, issues: ["silence"] } }
    },
    /** Normalise + persist a reference and register the clone voice. Throws on consent/limit; returns quality on a rejected clip. */
    async createClone(input: { name: string; consent: boolean; audio: Buffer }): Promise<{ ok: boolean; clone?: VoiceClone; durationSec: number; quality: CloneQuality }> {
      if (!input.consent) throw new VoiceUnavailableError(tm("srvVoice.errors.cloneConsent"))
      const sqlite = deps.sqlite()
      if (cloneCount(sqlite) >= MAX_CLONES) throw new VoiceUnavailableError(tm("srvVoice.errors.cloneLimit", { max: MAX_CLONES }))
      const { id, bare } = newCloneId()
      const emotiveUrl = readVoiceSettings(sqlite).emotiveUrl
      const r = await emotivePost(emotiveUrl, "/clone/prepare", { id: bare, audio_b64: input.audio.toString("base64"), persist: true }, fetchImpl)
      const quality = (r.quality as CloneQuality) ?? { ok: false, snrDb: 0, issues: ["silence"] }
      const durationSec = Number(r.durationSec ?? 0)
      if (r.ok !== true) return { ok: false, durationSec, quality }
      const clone: VoiceClone = {
        id, name: input.name.trim(), gender: r.gender === "male" ? "male" : "female",
        pitchHz: typeof r.pitchHz === "number" ? r.pitchHz : null, durationSec, consent: true, createdAt: Date.now(),
      }
      insertClone(sqlite, clone)
      cache.clear()
      return { ok: true, clone, durationSec, quality }
    },

    async status() {
      const settings = readVoiceSettings(deps.sqlite())
      return voiceStatus(settings, await keysOf())
    },

    /**
     * Speech → text, and with `pronunciation` also → which IPA phones were
     * said and how well they match the phrase to repeat (`target`, or in a
     * lesson sub-chat the lesson's current phrase; without one, what ASR
     * heard), in the lesson's language (`practice`, else the lesson's, else
     * English). Only an attempt at the phrase is scored: Russian speech,
     * questions and unrelated talk come back as `attempt.kind:
     * "conversation"` with no score. An attempt closer to the previous phrase
     * is scored against that one.
     *
     * Two ASR passes when it matters: the free one (Russian + the language)
     * for talk, and one forced to the lesson language when the free pass
     * came back in another language — short words otherwise turn Cyrillic
     * («bad» → «Бед»). `heardText` is what was actually recognised (the
     * forced pass for an attempt); the target stays separate. A scoring
     * failure never loses the transcript: it comes back as `pronunciationError`.
     */
    async transcribeWithPronunciation(input: {
      audio: Buffer; mimeType: string; language?: string; hints?: string[]; signal?: AbortSignal
      target?: string; previous?: string; lesson?: string | null; practice?: string | null; accent?: "en-us" | "en-gb"; log?: boolean
      /** Answer right after the free ASR pass; scoring finishes in the background (`pronunciationResult`). */
      async?: boolean
    }) {
      const started = Date.now()
      // In async mode the request may close before scoring ends: the background work keeps going.
      const scoreSignal = input.async ? undefined : input.signal
      const sqlite = deps.sqlite()
      const lesson = input.lesson ? readLesson(sqlite, input.lesson) : null
      const lang = lessonLanguage(input.practice) ?? lessonLanguageOf(lesson)
      // The learner switches to Russian to talk: Russian + English mixed, or detection for other languages.
      const language = input.language ?? (lang.code === "en" ? "mixed" : "auto")
      const fromLesson = lesson ? lessonTargets(sqlite, lesson.subChatId) : { target: null, previous: null }
      const target = input.target?.trim() || fromLesson.target
      const previousRaw = input.previous?.trim() || (input.target?.trim() ? null : fromLesson.previous)
      const previous = previousRaw && previousRaw.toLowerCase() !== target?.toLowerCase() ? previousRaw : null
      const keepLog = input.log !== false && (lesson ? lesson.log : true)
      const espeak = lang.code === "en" ? input.accent ?? "en-us" : lang.espeak
      const voiceId = lessonVoice(lang.code, "female")
      const native = (reference: string): Promise<PronunciationResult | null> => {
        if (!espeak || !voiceId) return Promise.resolve(null)
        const key = `${espeak}|${reference}`
        let entry = nativeScores.get(key)
        if (!entry) {
          entry = (async () => {
            const speech = await this.synthesize({ text: reference, voice: voiceId, engine: "local", format: "mp3", speed: 1 })
            const parts: Buffer[] = []
            for await (const chunk of speech.chunks) parts.push(Buffer.from(chunk))
            return scorePronunciation({ audio: Buffer.concat(parts), mimeType: speech.contentType.split(";")[0]!, reference, referenceSource: "target", lang: espeak, fetch: fetchImpl })
          })().catch((error: unknown) => {
            nativeScores.delete(key)
            log(`[voice] native reference failed: ${error instanceof Error ? error.message : String(error)}`)
            return null
          })
          nativeScores.set(key, entry)
          if (nativeScores.size > 300) nativeScores.delete(nativeScores.keys().next().value!)
        }
        return entry
      }
      const settle = (reference: string, referenceSource: PronunciationResult["referenceSource"]) =>
        (lang.phonemes && espeak
          ? Promise.all([
            scorePronunciation({ audio: input.audio, mimeType: input.mimeType, reference, referenceSource, lang: espeak, fetch: fetchImpl, signal: scoreSignal }),
            referenceSource === "heard" ? Promise.resolve(null) : native(reference),
          ]).then(([r, n]) => calibrateWithNative(r, n))
          : Promise.reject(new VoiceEngineError("phoneme", 0, tm("srvVoice.errors.noPhonemes"))))
          .then((r) => ({ ok: true as const, r }), (e: unknown) => ({ ok: false as const, e }))
      // With a target the scorings run beside ASR; otherwise the score needs the transcript.
      const scoringTarget = target ? settle(target, "target") : Promise.resolve(null)
      const scoringPrevious = target && previous ? settle(previous, "previous") : Promise.resolve(null)
      const rawAsr = await this.transcribe({ ...input, language })
      const asr = { ...rawAsr, text: cleanHeard(rawAsr.text) }
      const asrMs = Date.now() - started
      const finish = async (reservedId?: string) => {
      const [againstTarget, againstPrevious] = await Promise.all([scoringTarget, scoringPrevious])
      // The forced pass: the free one heard another language (or nothing) while a phrase is expected.
      // Latin-script text from the free pass is already in a Latin-script lesson language: no second pass.
      const latinOnly = /\p{Script=Latin}/u.test(asr.text) && !/\p{Script=Cyrillic}/u.test(asr.text)
      let practiceText: string | null = asr.language === lang.code || latinOnly ? (latinOnly ? asr.text : null) : null
      const words = (asr.text.match(/[\p{L}']+/gu) ?? []).length
      const targetWords = target?.split(/\s+/).length ?? 0
      const phonesNear = [againstTarget, againstPrevious].some((o) => o?.ok && (phoneSimilarity(o.r.heardIpa, o.r.expectedIpa) ?? 0) >= 0.45)
      if (target && practiceText === null && (words <= Math.max(3, targetWords + 1) || (phonesNear && words <= targetWords * 2 + 2))) {
        try {
          practiceText = cleanHeard((await this.transcribe({ ...input, language: lang.code })).text) || null
        } catch (error) {
          if (input.signal?.aborted) throw error
          log(`[voice] ${lang.code} pass failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      let decision: AttemptDecision
      let outcome: Awaited<ReturnType<typeof settle>> | null
      if (target) {
        decision = classifyAttempt({
          transcript: asr.text, language: asr.language, practiceText,
          target: { phrase: target, result: againstTarget?.ok ? againstTarget.r : null },
          previous: previous ? { phrase: previous, result: againstPrevious?.ok ? againstPrevious.r : null } : null,
        })
        outcome = decision.kind === "conversation" ? null : decision.against === "previous" ? againstPrevious : againstTarget
        // Only part of the phrase was said: score that part; the rest is «не сказано», not wrong.
        if (decision.partial) {
          const full = decision.against === "previous" ? previous! : target
          const fullOutcome = outcome
          const chunk = await settle(decision.partial.phrase, decision.against === "previous" ? "previous" : "target")
          const part = decision.partial
          outcome = chunk.ok ? { ok: true as const, r: mergePartial(full, chunk.r, part, fullOutcome?.ok ? fullOutcome.r : null) } : chunk
        }
      } else {
        decision = classifyAttempt({ transcript: asr.text, language: asr.language })
        outcome = decision.kind === "attempt" ? await settle(asr.text, "heard") : null
      }
      let pronunciation: PronunciationResult | null = null
      let pronunciationError: string | null = null
      if (outcome?.ok) pronunciation = outcome.r
      else if (outcome) {
        if (input.signal?.aborted) throw outcome.e
        pronunciationError = outcome.e instanceof Error ? outcome.e.message : String(outcome.e)
        log(`[voice] pronunciation failed: ${pronunciationError}`)
      } else if (decision.reason === "empty") pronunciationError = tm("srvVoice.errors.noSpeech")
      // What was really said: the language pass for an attempt, the free pass for talk.
      const heardText = (decision.kind === "attempt" ? practiceText ?? asr.text : asr.text).trim()
      const pronunciationId = rememberAttempt({ transcript: heardText, result: pronunciation, decision, target, ...(reservedId ? { heardFirst: asr.text } : {}) }, Date.now(), reservedId)
      if (pronunciation && keepLog) {
        try { recordAttempt(sqlite, pronunciation) } catch (error) { log(`[voice] pronunciation log failed: ${error instanceof Error ? error.message : String(error)}`) }
      }
      if (lesson) {
        try {
          // A partial try neither passes nor fails the phrase.
          noteLessonUtterance(sqlite, lesson.subChatId, { decision, phrase: decision.partial ? null : pronunciation?.reference ?? null, result: pronunciation })
        } catch (error) {
          log(`[voice] lesson state failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return {
        ...asr, pronunciation, pronunciationId, pronunciationError, totalMs: Date.now() - started, asrMs,
        practiceLanguage: lang.code, practiceText, heardText, pending: false as boolean,
        attempt: { ...decision, target: target ?? null, previous: previous ?? null } as TranscribeAttempt,
        // The user bubble is what was heard — never the target in its place (the card shows the target).
        messageText: heardText,
      }
      }
      if (!input.async) return finish()
      // Async: the bubble text now, the score when it is ready (long-poll `pronunciationResult`).
      const pronunciationId = reserveAttempt(asr.text, target)
      const job = finish(pronunciationId).catch((error: unknown) => {
        log(`[voice] pronunciation (async) failed: ${error instanceof Error ? error.message : String(error)}`)
        rememberAttempt({ transcript: asr.text, result: null, target }, Date.now(), pronunciationId)
        return null
      })
      asyncResults.set(pronunciationId, { at: Date.now(), job })
      for (const [id, r] of asyncResults) if (Date.now() - r.at > 15 * 60_000) asyncResults.delete(id)
      return {
        ...asr, pronunciation: null, pronunciationId, pronunciationError: null, totalMs: Date.now() - started, asrMs,
        practiceLanguage: lang.code, practiceText: null, heardText: asr.text, pending: true as boolean,
        attempt: { kind: "pending" as const, against: null, similarity: null, target: target ?? null, previous: previous ?? null } as TranscribeAttempt,
        messageText: asr.text,
      }
    },

    /** An async transcribe's full result once scored, waiting up to `waitMs`; null when unknown or expired. */
    async pronunciationResult(id: string, waitMs = 0) {
      const entry = asyncResults.get(id)
      if (!entry) return null
      const done = await Promise.race([entry.job, new Promise<"wait">((resolve) => setTimeout(() => resolve("wait"), Math.max(0, Math.min(waitMs, 20_000))))])
      if (done === "wait") return { pronunciationId: id, pending: true as const }
      return done
    },

    /** What live dictation needs of the owner's «Словарь»: the words to expect, and the known mis-hearings put right. */
    ownerWords(hints?: string[]): { vocabulary: string[]; fix: (text: string) => string } {
      const sqlite = deps.sqlite()
      const terms = listUserVocabulary(sqlite)
      return { vocabulary: buildVocabulary(sqlite, { hints }), fix: (text) => applyAliases(text, terms) }
    },

    async transcribe(input: { audio: Buffer; mimeType: string; language?: string; hints?: string[]; signal?: AbortSignal }): Promise<TranscribeResult & { latencyMs: number; vocabularySize: number }> {
      if (input.audio.length === 0) throw new VoiceUnavailableError(tm("srvVoice.errors.emptyRecording"))
      if (input.audio.length > MAX_TRANSCRIBE_BYTES) throw new VoiceUnavailableError(tm("srvVoice.errors.recordingTooBig"))
      const sqlite = deps.sqlite()
      const settings = readVoiceSettings(sqlite)
      const keys = await keysOf()
      const order = asrOrder(settings, keys)
      if (!order.length) throw new VoiceUnavailableError(tm("srvVoice.errors.asrNotConfigured"))
      const vocabulary = buildVocabulary(sqlite, { hints: input.hints })
      const userTerms = listUserVocabulary(sqlite)
      const started = Date.now()
      let lastError: unknown
      for (const engine of order) {
        try {
          const result = await transcribeWith(engine, keys, settings, { audio: input.audio, mimeType: input.mimeType, language: input.language, vocabulary }, fetchImpl, input.signal)
          // «Исправить» taught us these mis-hearings: put the right spelling back.
          return { ...result, text: applyAliases(result.text, userTerms), latencyMs: Date.now() - started, vocabularySize: vocabulary.length }
        } catch (error) {
          if (input.signal?.aborted) throw error
          lastError = error
          log(`[voice] ASR ${engine} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      throw lastError instanceof Error ? lastError : new VoiceEngineError("asr", 502, tm("srvVoice.errors.asrFailed"))
    },

    /**
     * Streams audio. The engine is chosen before the first byte, so a failure
     * to start falls back to the next engine; a failure mid-stream ends it.
     */
    async synthesize(input: { text: string; format?: AudioFormat; voice?: string | null; speed?: number; engine?: TtsEngine; lang?: string | null; signal?: AbortSignal }): Promise<SynthesizeOutput> {
      // Lesson-language speech (<en>, <lang de>, <repeat>) is never read by the Russian voice.
      const segments = voiceSegments(input.text, { repeatLang: input.lang, keepSay: true })
      if (segments.some((s) => s.lang !== "default") && readVoiceSettings(deps.sqlite()).localUrl) return this.synthesizeSegments(input, segments)
      const text = toSpeakable(input.text, MAX_SYNTHESIZE_CHARS)
      if (!text) throw new VoiceUnavailableError(tm("srvVoice.errors.nothingToSpeak"))
      const settings = readVoiceSettings(deps.sqlite())
      const keys = await keysOf()
      const base = ttsOrder(settings, keys)
      // emotive-*, user clones, AND the four named Russian voice-designs all run on the «Живой голос»
      // (OmniVoice) engine, picked by voice alone; they still fall back to the other engines if the
      // sidecar is unavailable (and synthesizeEmotive itself finishes in Piper on a hard failure).
      const selectedVoice = input.voice ?? settings.voice
      const voiceImpliesEmotive = !input.engine && voiceUsesOmnivoice(selectedVoice)
      const order = input.engine
        ? (base.includes(input.engine) ? [input.engine] : [])
        : voiceImpliesEmotive && base.includes("emotive")
          ? (["emotive", ...base.filter((e) => e !== "emotive")] as TtsEngine[])
          : base
      if (!order.length) throw new VoiceUnavailableError(tm("srvVoice.errors.ttsNotConfigured"))
      const format = input.format ?? "mp3"
      const speed = input.speed ?? settings.speed
      let lastError: unknown
      for (const engine of order) {
        // A voice id belongs to the chosen engine; fallbacks use their default voice.
        const voice = engine === order[0] ? input.voice ?? settings.voice : null
        const key = createHash("sha256").update(JSON.stringify([engine, voice, speed, format, settings.elevenLabsModel, settings.ttsInstructions, text])).digest("hex")
        const hit = cache.get(key)
        if (hit) {
          return { engine: hit.engine, model: hit.model, voice: hit.voice, contentType: hit.contentType, ...(hit.sampleRate ? { sampleRate: hit.sampleRate } : {}), cached: true, text, chunks: (async function* () { yield new Uint8Array(hit.audio) })() }
        }
        // «emotive» finishes a too-slow reply in the Piper voice whose gender matches the chosen voice.
        const fallbackVoice = engine === "emotive" ? emotiveFallbackVoice(voice, deps.sqlite()) : null
        try {
          const stream = await synthesizeWith(engine, keys, settings, { text, format, voice, speed, instructions: settings.ttsInstructions, fallbackVoice }, fetchImpl, input.signal)
          const parts: Buffer[] = []
          const cacheable = text.length <= 600
          const chunks = (async function* () {
            let complete = false
            try {
              for await (const chunk of stream.chunks) {
                if (cacheable) parts.push(Buffer.from(chunk))
                yield chunk
              }
              complete = true
            } finally {
              if (complete && cacheable && parts.length && !stream.fellBack?.()) {
                cache.set(key, { contentType: stream.contentType, sampleRate: stream.sampleRate, engine: stream.engine, voice: stream.voice, model: stream.model, audio: Buffer.concat(parts) })
              }
            }
          })()
          return { ...stream, chunks, cached: false, text }
        } catch (error) {
          if (input.signal?.aborted) throw error
          lastError = error
          log(`[voice] TTS ${engine} failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      throw lastError instanceof Error ? lastError : new VoiceEngineError("tts", 502, tm("srvVoice.errors.ttsFailed"))
    },

    /**
     * A reply with lesson-language segments: the usual voice for the rest,
     * the language's Piper voice (same gender) for its words, slowed for
     * `slow`. Always PCM 24 kHz (the Content-Type says so), whatever format
     * was asked; the next segment is synthesized while the current one plays.
     */
    async synthesizeSegments(input: { text: string; voice?: string | null; speed?: number; engine?: TtsEngine; signal?: AbortSignal }, segments: VoiceSegment[]): Promise<SynthesizeOutput> {
      const sqlite = deps.sqlite()
      const gender = voiceGender(input.voice ?? readVoiceSettings(sqlite).voice, sqlite)
      const open = async (seg: VoiceSegment): Promise<SynthesizeOutput | null> => {
        const foreign = seg.lang !== "default" && lessonLanguage(seg.lang) ? lessonVoice(seg.lang, gender) : null
        const plain = { text: seg.text, format: "pcm" as const, voice: input.voice, speed: input.speed, engine: input.engine, signal: input.signal }
        try {
          if (!foreign) return await this.synthesize(plain)
          return await this.synthesize({ text: seg.text, format: "pcm", voice: foreign, engine: "local", speed: seg.slow ? LESSON_SPEED.slow : LESSON_SPEED.normal, signal: input.signal })
        } catch (error) {
          if (input.signal?.aborted) throw error
          log(`[voice] segment (${seg.lang}) failed: ${error instanceof Error ? error.message : String(error)}`)
          // The language's voice is missing: the words still get said.
          if (foreign) return this.synthesize(plain).catch(() => null)
          return null
        }
      }
      const first = await open(segments[0]!)
      if (!first && segments.length === 1) throw new VoiceUnavailableError(tm("srvVoice.errors.nothingToSpeak"))
      const text = segments.map((s) => s.text).join(" ")
      const chunks = (async function* () {
        let current: Promise<SynthesizeOutput | null> = Promise.resolve(first)
        for (let i = 0; i < segments.length; i += 1) {
          const out = await current
          const next = i + 1 < segments.length ? open(segments[i + 1]!) : null
          next?.catch(() => null)
          if (out) yield* resamplePcm16(out.chunks, out.sampleRate ?? 24_000, 24_000)
          if (next) current = next
        }
      })()
      const head = first ?? { engine: "local" as TtsEngine, model: "segments", voice: input.voice ?? "" }
      return { engine: head.engine, model: head.model, voice: head.voice, contentType: "audio/L16;rate=24000;channels=1", sampleRate: 24_000, cached: false, text, chunks }
    },
  }
}

export type VoiceService = ReturnType<typeof createVoiceService>

/** Foreign speech at a lesson's normal and slowed («<en slow>») tempo. */
export const LESSON_SPEED = { normal: 1, slow: 0.7 }

let shared: VoiceService | null = null
/** The process-wide service on the profile database. */
export function getVoiceService(): VoiceService {
  // Demo mode: the service can never reach a speech provider or sidecar.
  if (!shared) shared = createVoiceService({ sqlite: () => getSqlite(), ...(isDemoMode() ? { fetch: demoBlockedFetch as unknown as FetchLike } : {}) })
  return shared
}
