/**
 * Студия: OpenRouter. Images are one synchronous call (POST /images), videos an asynchronous job (POST /videos, poll, download).
 * Speech (POST /audio/speech, raw bytes) and transcription (POST /audio/transcriptions, JSON with base64 audio) are synchronous;
 * their models are found with the `output_modalities=speech|transcription` filters of /models (the plain list has neither).
 * The catalog endpoints' field names were read from the docs on 2026-11-27 and not all confirmed against the live service, so
 * every field is read defensively: a missing one means "the model decides", never a failure.
 */
import { withStudioModelDefaults, type StudioKind, type StudioModel, type StudioPrice } from "../../../../shared/studio"
import { IMAGE_MAX_BYTES } from "../download"
import { StudioFailure, failureFromText } from "../errors"
import { asArray, asNumber, asString, isRecord, providerJson, SYNC_IMAGE_TIMEOUT_MS, type Json } from "../http"
import { openRouterSpeechPrice, openRouterTranscribePrice } from "./audio-prices"
import { bearer, listModels as listAudioModels, speech, transcribe, type AudioEndpoint } from "./openai-audio"
import { applyLearned, lessonOf, mapSpeechModel, mergeLearned, parseSpeechRefusal, pcmFormatOf, planSpeech, readLearned, refusedFailure, sameBody, wireOfBytes, writeLearned } from "./openrouter-speech"
import { convertSpeech } from "../speech-transcode"
import { dataUrl, isOwnHost, type AdapterDeps, type StudioAdapter, type StudioExternalRef, type StudioFinished, type StudioInputAudio, type StudioInputImage, type StudioOutputFile, type StudioPollResult, type StudioRequest, type StudioSubmitResult } from "./types"

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1"

/**
 * The audio endpoints' shapes are confirmed from OpenRouter's docs (2026-11-28) but were not exercised with a paid call, so the
 * whole audio side can be switched off here or with `createOpenRouterAdapter({ audio: false })`.
 */
export const OPENROUTER_AUDIO_ENABLED = true

/** The audio modalities OpenRouter files its speech and transcription models under. */
const AUDIO_MODALITY: Partial<Record<StudioKind, string>> = { audio: "speech", transcript: "transcription" }
/** Raw audio per request, so that its base64 stays well under the body sizes providers accept. */
const TRANSCRIBE_BYTES_MAX = 20 * 1024 * 1024

export function mapOpenRouterAudioModel(raw: unknown, kind: StudioKind): StudioModel | null {
  if (!isRecord(raw) || (kind !== "audio" && kind !== "transcript")) return null
  const id = asString(raw.id) ?? asString(raw.slug) ?? asString(raw.canonical_slug)
  if (!id) return null
  const base = { provider: "openrouter" as const, id, kind, label: asString(raw.name) ?? id, description: asString(raw.description) }
  if (kind === "audio") {
    return mapSpeechModel(raw, id, base.label, base.description)
  }
  return withStudioModelDefaults({
    ...base, price: openRouterTranscribePrice(raw.pricing), audioInput: "required",
    maxInputBytes: TRANSCRIBE_BYTES_MAX, timestamps: ["segments", "words"],
  })
}

/** A list of strings from `[..]` or from an `{ enum | values | options | allowed }` wrapper. */
export function stringList(value: unknown): string[] {
  const list = Array.isArray(value) ? value : isRecord(value) ? asArray(value.enum ?? value.values ?? value.options ?? value.allowed) : []
  return list.map((item) => (typeof item === "number" ? String(item) : asString(item))).filter((item): item is string => item !== null)
}

/** First of `names` found on the model itself or inside its `capabilities` / `parameters` block. */
function capability(raw: Json, names: string[]): unknown {
  for (const holder of [raw, raw.capabilities, raw.parameters, raw.supported_parameters]) {
    if (!isRecord(holder)) continue
    for (const name of names) if (holder[name] !== undefined && holder[name] !== null) return holder[name]
  }
  return undefined
}

function priceOf(raw: Json, kind: StudioKind): StudioPrice | null {
  const unit = kind === "video" ? "second" : "image"
  const sku = raw.pricing_skus
  if (isRecord(sku)) {
    const amounts = Object.values(sku)
      .map((entry) => asNumber(isRecord(entry) ? entry.price ?? entry.usd ?? entry.cost : entry))
      .filter((n): n is number => n !== null && n > 0)
    if (amounts.length) return { unit, usd: Math.min(...amounts) }
  }
  const pricing = isRecord(raw.pricing) ? raw.pricing : null
  if (!pricing) return null
  const perUnit = asNumber(kind === "video" ? pricing.per_second ?? pricing.second ?? pricing.video : pricing.image ?? pricing.per_image)
  if (perUnit !== null && perUnit > 0) return { unit, usd: perUnit }
  const perRequest = asNumber(pricing.request)
  return perRequest !== null && perRequest > 0 ? { unit: "request", usd: perRequest } : null
}

export function mapOpenRouterModel(raw: unknown, kind: StudioKind): StudioModel | null {
  if (!isRecord(raw)) return null
  const id = asString(raw.id) ?? asString(raw.slug) ?? asString(raw.canonical_slug)
  if (!id) return null
  const aspectRatios = stringList(capability(raw, ["supported_aspect_ratios", "aspect_ratios"]))
  const resolutions = stringList(capability(raw, ["supported_resolutions", "resolutions"]))
  const durations = stringList(capability(raw, ["supported_durations", "durations"])).map(Number).filter((n) => Number.isInteger(n) && n > 0)
  const audio = capability(raw, ["generate_audio", "audio"]) === true
  let imageInput: StudioModel["imageInput"]
  let maxInputImages: number
  if (kind === "video") {
    // Image-to-video goes through first/last frames; a model with none is text-only.
    const frames = stringList(raw.supported_frame_images)
    imageInput = frames.length ? "optional" : "none"
    maxInputImages = Math.min(2, frames.length)
  } else {
    const modalities = stringList(isRecord(raw.architecture) ? raw.architecture.input_modalities : raw.input_modalities)
    // No modality data: offer the input and let the provider answer 400 if it takes none (nothing is charged for that).
    imageInput = modalities.length === 0 || modalities.includes("image") ? "optional" : "none"
    maxInputImages = imageInput === "none" ? 0 : 4
  }
  return withStudioModelDefaults({
    provider: "openrouter", id, kind,
    label: asString(raw.name) ?? id,
    description: asString(raw.description),
    imageInput, maxInputImages, aspectRatios, resolutions,
    durations: kind === "video" ? durations : [],
    maxCount: kind === "video" ? 1 : 4,
    audio: kind === "video" && audio,
    price: priceOf(raw, kind),
  })
}

const imageRef = (image: StudioInputImage) => ({ type: "image_url", image_url: { url: dataUrl(image) } })

function outputFromImageEntry(entry: unknown): StudioOutputFile | null {
  if (!isRecord(entry)) return null
  const b64 = asString(entry.b64_json)
  if (b64) {
    if ((b64.length * 3) / 4 > IMAGE_MAX_BYTES + 3) throw new StudioFailure("too-large", "The output is larger than Studio stores")
    return { kind: "bytes", bytes: Buffer.from(b64, "base64") }
  }
  const url = asString(entry.url)
  return url ? { kind: "url", url } : null
}

const usageCost = (json: Json): number | null => (isRecord(json.usage) ? asNumber(json.usage.cost) : null)

/** The model ids a variant (`x/y-free:free`, `x/y:free`, `x/y:nitro`) is a no-cost or tuned copy of, nearest first. */
export function siblingIds(id: string): string[] {
  const base = id.replace(/:[a-z0-9_-]+$/i, "")
  const out = [base, base.replace(/-free$/i, "")]
  return out.filter((candidate, index) => candidate !== id && out.indexOf(candidate) === index)
}

const hasSpeechParameters = (raw: Json): boolean =>
  Array.isArray(raw.output_modalities) && raw.output_modalities.some((entry) => isRecord(entry) && entry.type === "speech" && isRecord(entry.supported_parameters))

/**
 * Merges the two speech listings. `/audio/speech/models` is the rich one (voices, formats, speed) but leaves out the `:free`
 * variants; the plain `/models?output_modalities=speech` filter lists them with next to no detail. An entry only the plain list
 * has is kept, and takes the parameter block of the model it is a copy of (`x/y:free`, `x/y-free:free` -> `x/y`) when that one
 * is in the rich list, so its formats and voices are known; otherwise the table of defaults decides.
 */
export function mergeSpeechLists(rich: Json[], plain: Json[]): Json[] {
  const idOf = (raw: Json): string | null => asString(raw.id) ?? asString(raw.slug) ?? asString(raw.canonical_slug)
  const byId = new Map<string, Json>()
  for (const raw of rich) { const id = idOf(raw); if (id) byId.set(id, raw) }
  const out = [...rich]
  for (const raw of plain) {
    const id = idOf(raw)
    if (!id || byId.has(id)) continue
    let entry = raw
    if (!hasSpeechParameters(raw)) {
      const sibling = siblingIds(id).map((candidate) => byId.get(candidate)).find((candidate): candidate is Json => !!candidate && hasSpeechParameters(candidate))
      if (sibling) {
        const voices = asArray(raw.supported_voices)
        entry = { ...raw, input_modalities: sibling.input_modalities, output_modalities: sibling.output_modalities, ...(voices.length ? { supported_voices: voices } : {}) }
      }
    }
    byId.set(id, entry)
    out.push(entry)
  }
  return out
}

/**
 * The raw entries of the audio catalog. Speech comes from `/audio/speech/models`, which publishes each model's voices, formats,
 * speed range and instructions, merged with the plain `/models?output_modalities=speech` filter, which also lists the free
 * variants the rich listing leaves out. Either one alone is enough when the other is unavailable.
 */
async function listAudioList(endpoint: AudioEndpoint, kind: StudioKind): Promise<Json[]> {
  if (kind === "audio") {
    let rich: Json[] = []
    try {
      rich = await listAudioModels(endpoint, {}, "/audio/speech/models")
    } catch (error) {
      if (error instanceof StudioFailure && (error.code === "unauthorized" || error.code === "canceled")) throw error
    }
    let plain: Json[] = []
    try {
      plain = await listAudioModels(endpoint, { output_modalities: AUDIO_MODALITY[kind]! })
    } catch (error) {
      if (rich.length === 0 || (error instanceof StudioFailure && (error.code === "unauthorized" || error.code === "canceled"))) throw error
    }
    return mergeSpeechLists(rich, plain)
  }
  return listAudioModels(endpoint, { output_modalities: AUDIO_MODALITY[kind]! })
}

export function createOpenRouterAdapter(deps: AdapterDeps & { audio?: boolean } = {}): StudioAdapter {
  const doFetch = deps.fetch ?? fetch
  const audioEnabled = deps.audio ?? OPENROUTER_AUDIO_ENABLED
  const endpointOf = (key: string): AudioEndpoint => ({ baseUrl: OPENROUTER_BASE, fetch: doFetch, headers: bearer(key), key })

  async function submitAudio(key: string, model: StudioModel, request: StudioRequest, audio: StudioInputAudio | null, signal: AbortSignal): Promise<StudioSubmitResult> {
    if (!audioEnabled) throw new StudioFailure("unsupported", "OpenRouter audio is switched off")
    const endpoint = endpointOf(key)
    if (model.kind === "audio") {
      if (!request.prompt.trim()) throw new StudioFailure("bad-request", "There is no text to speak")
      return submitSpeech(endpoint, model, request, signal)
    }
    if (!audio) throw new StudioFailure("bad-request", "There is no audio to transcribe")
    const { transcript, costUsd } = await transcribe(endpoint, {
      model: model.id, audio, body: "json-base64", timeoutMs: request.timeoutMs, signal,
      responseFormat: "verbose_json",
      granularities: request.timestamps === "words" ? ["segment", "word"] : ["segment"],
      language: request.language, prompt: request.prompt.trim() ? request.prompt : null, diarize: request.diarize && model.diarize,
    })
    return { state: "done", files: [], costUsd, transcript }
  }
  /**
   * One speech request, with at most one corrected repeat. The body fits the model (see openrouter-speech.ts); when a provider still
   * answers 400 with a refusal that names what is wrong (a format it does not make, a missing voice, an unsupported speed), the
   * request is rebuilt without it and sent once more. A 400 is a validation refusal, so nothing was generated or charged and the
   * repeat is not a second charge. What the refusal taught is kept in kv once the corrected request worked. The audio is then
   * converted to the owner's format when the model could not make it.
   */
  async function submitSpeech(endpoint: AudioEndpoint, catalogModel: StudioModel, request: StudioRequest, signal: AbortSignal): Promise<StudioSubmitResult> {
    let learned = readLearned(deps.kv, catalogModel.id)
    let plan = planSpeech(applyLearned(catalogModel, learned), request)
    let corrected = false
    let reply: Awaited<ReturnType<typeof speech>>
    for (;;) {
      try {
        reply = await speech(endpoint, { timeoutMs: request.timeoutMs, signal, body: plan.body })
        break
      } catch (error) {
        const refusal = error instanceof StudioFailure && error.code === "bad-request" ? parseSpeechRefusal(error.message) : null
        if (!refusal || !(error instanceof StudioFailure)) throw error
        const lesson = lessonOf(applyLearned(catalogModel, learned), refusal)
        const next = lesson ? mergeLearned(learned, lesson) : learned
        const nextPlan = planSpeech(applyLearned(catalogModel, next), request)
        // Nothing to correct (a voice is required and none is known), or the corrected request was refused too.
        if (corrected || sameBody(nextPlan, plan)) throw refusedFailure(error, refusal)
        learned = next
        plan = nextPlan
        corrected = true
      }
    }
    if (corrected) writeLearned(deps.kv, catalogModel.id, learned)
    const wire = wireOfBytes(reply.bytes, reply.contentType, plan.wire)
    if (wire === plan.target) return { state: "done", files: [{ kind: "bytes", bytes: reply.bytes }], costUsd: null }
    const bytes = await convertSpeech(reply.bytes, { from: wire, to: plan.target, ...pcmFormatOf(catalogModel.id, reply.contentType) }, { runner: deps.mediaRunner, signal })
    return { state: "done", files: [{ kind: "bytes", bytes }], costUsd: null }
  }
  const call = (key: string, path: string, init: { method?: "GET" | "POST"; body?: unknown; timeoutMs?: number } = {}) =>
    providerJson({ fetch: doFetch, url: `${OPENROUTER_BASE}${path}`, headers: { Authorization: `Bearer ${key}` }, key, ...init })

  return {
    id: "openrouter",

    async listModels(key, kind) {
      if (kind === "audio" || kind === "transcript") {
        if (!audioEnabled) return []
        const list = await listAudioList(endpointOf(key), kind)
        const seen = new Set<string>()
        return list.flatMap((raw) => {
          const model = mapOpenRouterAudioModel(raw, kind)
          if (!model || seen.has(model.id)) return []
          seen.add(model.id)
          return [kind === "audio" ? applyLearned(model, readLearned(deps.kv, model.id)) : model]
        })
      }
      if (kind !== "image" && kind !== "video") return []
      const { json } = await call(key, kind === "video" ? "/videos/models" : "/images/models")
      const list = Array.isArray(json) ? json : isRecord(json) ? asArray(json.data ?? json.models) : []
      const seen = new Set<string>()
      return list.flatMap((raw) => {
        const model = mapOpenRouterModel(raw, kind)
        if (!model || seen.has(model.id)) return []
        seen.add(model.id)
        return [model]
      })
    },

    async test(key) {
      // The key's own info: answers 401 for a bad key, costs nothing.
      await call(key, "/key")
    },

    async submit(key, model, request, { images, audio }, signal) {
      if (model.kind === "audio" || model.kind === "transcript") return submitAudio(key, model, request, audio, signal)
      if (model.kind === "image") {
        const { json } = await call(key, "/images", {
          timeoutMs: SYNC_IMAGE_TIMEOUT_MS,
          body: {
            model: model.id, prompt: request.prompt, n: request.count,
            ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
            ...(request.resolution ? { resolution: request.resolution } : {}),
            ...(request.seed !== undefined ? { seed: request.seed } : {}),
            ...(images.length ? { input_references: images.map(imageRef) } : {}),
          },
        })
        const body = isRecord(json) ? json : {}
        const files = asArray(body.data).map(outputFromImageEntry).filter((file): file is StudioOutputFile => file !== null)
        if (files.length === 0) throw new StudioFailure("provider-error", "The provider returned no image")
        return { state: "done", files, costUsd: usageCost(body) }
      }
      const frames = images.slice(0, 2).map((image, index) => ({ ...imageRef(image), frame_type: index === 0 ? "first_frame" : "last_frame" }))
      const { json } = await call(key, "/videos", {
        body: {
          model: model.id, prompt: request.prompt,
          ...(request.duration ? { duration: request.duration } : {}),
          ...(request.resolution ? { resolution: request.resolution } : {}),
          ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
          ...(request.audio !== undefined ? { generate_audio: request.audio } : {}),
          ...(request.seed !== undefined ? { seed: request.seed } : {}),
          ...(frames.length ? { frame_images: frames } : {}),
        },
      })
      const id = isRecord(json) ? asString(json.id) : null
      if (!id) throw new StudioFailure("provider-error", "The provider did not return a job id")
      return { state: "pending", ref: { id } }
    },

    async poll(key, ref: StudioExternalRef): Promise<StudioPollResult> {
      const id = ref.id
      if (!id) throw new StudioFailure("internal", "Lost the job reference")
      const { json } = await call(key, `/videos/${encodeURIComponent(id)}`)
      const body = isRecord(json) ? json : {}
      const status = asString(body.status) ?? "pending"
      if (status === "completed") {
        const listed = stringList(body.unsigned_urls).length ? stringList(body.unsigned_urls) : stringList(body.urls)
        // The poll URLs are on openrouter.ai and need the key; the content endpoint is the documented fallback.
        const urls = listed.length ? listed : [`${OPENROUTER_BASE}/videos/${encodeURIComponent(id)}/content?index=0`]
        const done: StudioFinished = { files: urls.map((url) => ({ kind: "url" as const, url })), costUsd: usageCost(body) }
        return { state: "done", ...done }
      }
      if (status === "failed") {
        const detail = isRecord(body.error) ? asString(body.error.message) : asString(body.error)
        return { state: "failed", error: failureFromText(detail ?? "The provider could not generate the video", key).toError() }
      }
      if (status === "cancelled") return { state: "failed", error: { code: "canceled", message: null } }
      if (status === "expired") return { state: "failed", error: { code: "provider-error", message: "The job expired at the provider" } }
      return { state: "running", progress: null }
    },

    downloadAuthorization: (key, url) => (isOwnHost(url, "openrouter.ai") ? `Bearer ${key}` : null),
  }
}
