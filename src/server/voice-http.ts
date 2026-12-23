/**
 * `/voice/*` of the headless server (over the phone tunnel):
 *   POST /voice/transcribe   raw audio body (chunked upload is fine), Content-Type audio/*,
 *                            ?language=ru|en|auto|mixed, X-Voice-Hints: URL-encoded comma list (contact names)
 *                            → { text, language, engine, model, latencyMs, audioBytes }
 *                            &pronunciation=1[&target=<phrase>][&previous=<phrase>][&lesson=<subChatId>][&practice=en|de|…][&accent=en-us|en-gb][&log=0]
 *                            (language defaults to mixed (en) / auto; in a lesson the language, target and previous come from the lesson)
 *                            → + { attempt{kind attempt|conversation, reason, against, target, previous}, messageText (= heardText: what was
 *                                  recognised, never the target), heardText, practiceText (the pass forced to the lesson language), practiceLanguage,
 *                                  pronunciationId, reference, referenceSource, phonemes, heardIpa, expectedIpa,
 *                                  alignment[{word, expected, heard, score, phones[]}], errors[], overall, pronunciationError }
 *                            &async=1: answers after the free ASR pass ({pending: true, heardText, pronunciationId});
 *                            the score follows from
 *   GET  /voice/pronunciation/<pronunciationId>?wait=<ms>  → the same JSON once scored ({pending: true} on timeout)
 *   POST /voice/synthesize   JSON { text, format?: "opus"|"mp3"|"pcm", voice?, speed?, lang? }
 *                            → streamed audio (chunked), X-Voice-Engine / -Voice / -Cached /
 *                              -Sample-Rate (pcm) headers. Text with lesson-language tags
 *                              (<en>, <en slow>, <lang de>, <repeat>) is spoken segment by segment —
 *                              those in the language's Piper voice — and always comes back as PCM 24 kHz.
 *   GET  /voice/status       engines, voices and the owner's voice/speed (device token only)
 * A device token reaches all three; a phone's lock-screen token (`gla_`) only
 * transcribe and synthesize. The transport authenticates before calling here.
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import { z } from "zod"
import { ACCEPTED_AUDIO_TYPES, VOICE_CATALOG, VoiceEngineError } from "../main/lib/voice/engines"
import { MAX_SYNTHESIZE_CHARS, MAX_TRANSCRIBE_BYTES, VoiceUnavailableError, type VoiceService } from "../main/lib/voice/service"
import { noteVoiceAudio, noteVoiceHeard } from "../main/lib/voice/turn-timing"
import { pronunciationBody, pronunciationPollBody } from "../main/lib/voice/pronunciation-body"
import { tm } from "../main/lib/i18n"

export const VOICE_PREFIX = "/voice"

export type VoiceCaller = "device" | "locked"
export type VoicePathHandler = (req: IncomingMessage, res: ServerResponse, pathname: string, caller: VoiceCaller) => Promise<void>

const synthesizeBody = z.object({
  text: z.string().min(1).max(20_000),
  /** opus | mp3 | pcm (s16le mono); aliases ogg_opus, pcm_s16le_24000. */
  format: z.enum(["opus", "mp3", "pcm", "ogg_opus", "pcm_s16le_24000"]).optional(),
  voice: z.string().max(120).optional(),
  speed: z.number().min(0.5).max(2).optional(),
  /** The lesson language of `<repeat>` (default: the reply's own language tags, else en). */
  lang: z.string().max(8).optional(),
}).strict()

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(payload)), "Cache-Control": "no-store", ...headers })
  res.end(payload)
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > limit) return null
    parts.push(chunk as Buffer)
  }
  return Buffer.concat(parts)
}

function hintsOf(req: IncomingMessage): string[] {
  const raw = req.headers["x-voice-hints"]
  const value = Array.isArray(raw) ? raw.join(",") : raw
  if (!value || value.length > 16_384) return []
  try {
    return decodeURIComponent(value).split(",").map((h) => h.trim()).filter(Boolean).slice(0, 100)
  } catch {
    return []
  }
}

/** A URL-encoded header value (targets may be any language). */
function headerText(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  if (!value) return null
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function errorStatus(error: unknown): { status: number; body: { error: string; message: string } } {
  if (error instanceof VoiceUnavailableError) return { status: 503, body: { error: "voice_unavailable", message: error.message } }
  if (error instanceof VoiceEngineError) return error.status === 400
    ? { status: 400, body: { error: "unsupported_format", message: error.message } }
    : { status: 502, body: { error: "engine_failed", message: error.message } }
  return { status: 500, body: { error: "internal_error", message: tm("srvVoice.errors.voiceServiceUnavailable") } }
}

export function createVoiceHandler(options: { service: () => VoiceService; log?: (message: string) => void }): VoicePathHandler {
  const log = options.log ?? ((message: string) => console.log(message))

  return async (req, res, pathname, caller) => {
    const route = pathname.slice(VOICE_PREFIX.length)
    const abort = new AbortController()
    res.on("close", () => { if (!res.writableFinished) abort.abort() })

    if (route === "/status") {
      if (caller !== "device") { sendJson(res, 403, { error: "forbidden" }); return }
      if (req.method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" }); return }
      const service = options.service()
      const settings = service.settings()
      sendJson(res, 200, { ...(await service.status()), voice: settings.voice, speed: settings.speed, ttsEngine: settings.ttsEngine, asrEngine: settings.asrEngine, voices: VOICE_CATALOG, formats: ["mp3", "pcm"], acceptedAudio: ACCEPTED_AUDIO_TYPES })
      return
    }

    if (route === "/transcribe") {
      if (req.method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" }); return }
      const mimeType = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase()
      if (!ACCEPTED_AUDIO_TYPES.includes(mimeType)) { sendJson(res, 415, { error: "unsupported_media_type", accepted: ACCEPTED_AUDIO_TYPES }); return }
      const audio = await readBody(req, MAX_TRANSCRIBE_BYTES)
      if (!audio) { sendJson(res, 413, { error: "too_large", maxBytes: MAX_TRANSCRIBE_BYTES }); return }
      const query = new URL(req.url ?? "/", "http://local").searchParams
      const language = (query.get("language") ?? query.get("lang"))?.slice(0, 10) || undefined
      const pronunciation = /^(1|true|yes|on)$/i.test(query.get("pronunciation") ?? "") || /^(1|true)$/i.test(String(req.headers["x-voice-pronunciation"] ?? ""))
      try {
        if (pronunciation) {
          const target = (query.get("target") ?? headerText(req, "x-voice-target"))?.slice(0, 500) || undefined
          const previous = (query.get("previous") ?? headerText(req, "x-voice-previous"))?.slice(0, 500) || undefined
          const lesson = (query.get("lesson") ?? headerText(req, "x-voice-lesson"))?.slice(0, 64) || null
          const accent = query.get("accent") === "en-gb" ? "en-gb" : "en-us"
          const practice = (query.get("practice") ?? headerText(req, "x-voice-practice"))?.slice(0, 8) || null
          const result = await options.service().transcribeWithPronunciation({
            audio, mimeType, language, hints: hintsOf(req), signal: abort.signal, target, previous, lesson, practice, accent, log: query.get("log") !== "0",
            async: /^(1|true)$/i.test(query.get("async") ?? ""),
          })
          noteVoiceHeard(result.asrMs)
          log(`[voice] transcribe+pronunciation ${caller} ${audio.length}B ${result.engine} asr=${result.latencyMs}ms total=${result.totalMs}ms ${result.attempt.kind} score=${result.pronunciation?.overall.score ?? "—"}`)
          sendJson(res, 200, { ...pronunciationBody(result), audioBytes: audio.length })
          return
        }
        const result = await options.service().transcribe({ audio, mimeType, language, hints: hintsOf(req), signal: abort.signal })
        noteVoiceHeard(result.latencyMs)
        log(`[voice] transcribe ${caller} ${audio.length}B ${result.engine} ${result.latencyMs}ms`)
        sendJson(res, 200, { text: result.text, language: result.language, engine: result.engine, model: result.model, latencyMs: result.latencyMs, audioBytes: audio.length })
      } catch (error) {
        if (abort.signal.aborted) return
        log(`[voice] transcribe failed: ${error instanceof Error ? error.message : String(error)}`)
        const failure = errorStatus(error)
        sendJson(res, failure.status, failure.body)
      }
      return
    }

    // An async transcribe's score: long-poll until ready (or `wait` ms).
    if (route.startsWith("/pronunciation/")) {
      if (req.method !== "GET") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "GET" }); return }
      const id = decodeURIComponent(route.slice("/pronunciation/".length)).slice(0, 64)
      const wait = Number(new URL(req.url ?? "/", "http://local").searchParams.get("wait") ?? 0) || 0
      const result = await options.service().pronunciationResult(id, wait)
      if (!result) { sendJson(res, 404, { error: "not_found" }); return }
      sendJson(res, 200, pronunciationPollBody(id, result))
      return
    }

    if (route === "/synthesize") {
      if (req.method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" }); return }
      const raw = await readBody(req, 128 * 1024)
      let body: z.infer<typeof synthesizeBody>
      try {
        const parsed = synthesizeBody.safeParse(JSON.parse(raw?.toString("utf8") ?? ""))
        if (!parsed.success) { sendJson(res, 400, { error: "bad_request", issues: parsed.error.issues.map((i) => i.path.join(".") || i.message) }); return }
        body = parsed.data
      } catch {
        sendJson(res, 400, { error: "bad_request" })
        return
      }
      const format = body.format === "ogg_opus" ? "opus" : body.format === "pcm_s16le_24000" ? "pcm" : body.format
      // This deployment's engines (local Piper via speaches, OmniVoice) produce mp3/pcm, not opus.
      // Reject it here with a fast 400 rather than failing downstream after headers are sent.
      if (format === "opus") { sendJson(res, 400, { error: "unsupported_format", message: tm("srvVoice.errors.opusUnsupported") }); return }
      const started = Date.now()
      let output: Awaited<ReturnType<VoiceService["synthesize"]>>
      try {
        output = await options.service().synthesize({ ...body, format, signal: abort.signal })
      } catch (error) {
        if (abort.signal.aborted) return
        log(`[voice] synthesize failed: ${error instanceof Error ? error.message : String(error)}`)
        const failure = errorStatus(error)
        sendJson(res, failure.status, failure.body)
        return
      }
      res.writeHead(200, {
        "Content-Type": output.contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "X-Voice-Engine": output.engine, "X-Voice-Model": output.model, "X-Voice-Voice": encodeURIComponent(output.voice),
        ...(output.sampleRate ? { "X-Voice-Sample-Rate": String(output.sampleRate) } : {}),
        "X-Voice-Cached": output.cached ? "1" : "0", "X-Voice-Chars": String(Math.min(output.text.length, MAX_SYNTHESIZE_CHARS)),
      })
      let first = 0
      let bytes = 0
      try {
        for await (const chunk of output.chunks) {
          if (!first) { first = Date.now() - started; noteVoiceAudio(output.engine, first) }
          bytes += chunk.length
          if (!res.write(chunk)) await new Promise<void>((resolve) => res.once("drain", resolve))
          if (abort.signal.aborted) break
        }
        res.end()
        log(`[voice] synthesize ${caller} ${output.engine} ${output.text.length}ch first=${first}ms total=${Date.now() - started}ms ${bytes}B${output.cached ? " cached" : ""}`)
      } catch (error) {
        log(`[voice] synthesize stream broke: ${error instanceof Error ? error.message : String(error)}`)
        res.destroy()
      }
      return
    }

    // «Свой голос»: validate a reference without saving.
    if (route === "/clones/check") {
      if (caller !== "device") { sendJson(res, 403, { error: "forbidden" }); return }
      if (req.method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" }); return }
      const audio = await readBody(req, MAX_TRANSCRIBE_BYTES)
      if (!audio) { sendJson(res, 413, { error: "too_large", maxBytes: MAX_TRANSCRIBE_BYTES }); return }
      try {
        const r = await options.service().checkClone(audio)
        sendJson(res, 200, r)
      } catch (error) {
        const failure = errorStatus(error)
        sendJson(res, failure.status, failure.body)
      }
      return
    }

    // «Свой голос»: upload a reference, normalise + register the clone voice.
    if (route === "/clones") {
      if (caller !== "device") { sendJson(res, 403, { error: "forbidden" }); return }
      if (req.method !== "POST") { sendJson(res, 405, { error: "method_not_allowed" }, { Allow: "POST" }); return }
      const query = new URL(req.url ?? "/", "http://local").searchParams
      const name = (query.get("name") ?? "").slice(0, 60).trim()
      const consent = /^(1|true|yes|on)$/i.test(query.get("consent") ?? "")
      if (!name) { sendJson(res, 400, { error: "bad_request", message: tm("srvVoice.errors.voiceNameRequired") }); return }
      if (!consent) { sendJson(res, 400, { error: "consent_required", message: tm("srvVoice.errors.cloneConsent") }); return }
      const audio = await readBody(req, MAX_TRANSCRIBE_BYTES)
      if (!audio) { sendJson(res, 413, { error: "too_large", maxBytes: MAX_TRANSCRIBE_BYTES }); return }
      try {
        const r = await options.service().createClone({ name, consent, audio })
        if (!r.ok || !r.clone) { sendJson(res, 400, { error: "rejected", durationSec: r.durationSec, quality: r.quality }); return }
        log(`[voice] clone created ${r.clone.id} "${r.clone.name}" ${r.durationSec}s ${r.clone.gender}`)
        sendJson(res, 200, { id: r.clone.id, name: r.clone.name, voice: r.clone.id, durationSec: r.durationSec, quality: r.quality })
      } catch (error) {
        log(`[voice] clone create failed: ${error instanceof Error ? error.message : String(error)}`)
        const failure = errorStatus(error)
        sendJson(res, failure.status, failure.body)
      }
      return
    }

    sendJson(res, 404, { error: "not_found" })
  }
}
