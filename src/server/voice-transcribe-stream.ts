/**
 * Streaming ASR over WebSocket: `/voice/transcribe/stream`.
 *
 * The phone streams PCM16 LE mono 16 kHz audio WHILE the owner is talking. Protocol (agreed with mobile):
 *   phone → server: text `{type:"start", lang, hints?, pronunciation?, log?}` first, then binary PCM16
 *                   frames (~100 ms each), then `{type:"eos"}` (phone decides end-of-speech via its own
 *                   VAD — the server never ends the turn itself), or `{type:"cancel"}` to drop it.
 *   server → phone: `{type:"partial", text}` (≤ every ~300 ms), then `{type:"final", …}` with the exact
 *                   /voice/transcribe shape, or `{type:"error", code}` (same codes → phone falls back to POST).
 *
 * With TinyASR deployed (deploy/tinyasr) the audio goes on to its live session as it comes: the partials are its own and
 * the final text is there ~0.1 s after the end of speech. If it fails or heard nothing, the whole recording goes through
 * the service.
 *
 * Without it the incremental decode is done here with LocalAgreement on speaches' normal (warm) batch endpoint. While
 * audio streams in we re-transcribe the uncommitted tail (plus ~1 s overlap, with the committed text as the whisper
 * prompt) about once a second, one call in flight at a time; the word-prefix two consecutive passes agree on is committed
 * and its audio trimmed. At end of speech only the short uncommitted tail is decoded, so heardText lands fast. Plain voice
 * mode returns that transcript; lesson/pronunciation turns run the existing audio pipeline on the full buffered WAV.
 */
import { WebSocket } from "ws"
import { openAiCompatibleSpeech } from "../main/lib/voice/openai-compatible"
import type { VoiceService } from "../main/lib/voice/service"
import type { VoiceSettings } from "../main/lib/voice/settings"
import { openTinyDictation, tinyAsrUrl, type TinyDictation } from "../main/lib/voice/tinyasr"
import { cleanHeard } from "../main/lib/voice/pronunciation-attempt"
import { noteVoiceHeard } from "../main/lib/voice/turn-timing"

const SR = 16_000
const BYTES_PER_SEC = SR * 2
const MAX_UTTERANCE_SEC = 60
const MAX_BYTES = MAX_UTTERANCE_SEC * BYTES_PER_SEC
const PARTIAL_MIN_INTERVAL_MS = 300
const INTERIM_MIN_NEW_SEC = 0.8      // don't start a new interim pass until ~this much new audio arrived
const OVERLAP_SEC = 1.0              // re-decode this much already-committed audio for context
const ERR = { engine: "ENGINE_FAILED", bad: "BAD_REQUEST" } as const

type StartConfig = {
  type: "start"; lang?: string; hints?: string
  pronunciation?: { lesson?: string; accent?: "en-us" | "en-gb" } | { practice: string; target?: string }
  log?: boolean
}
type Word = { word: string; start: number; end: number } // seconds, absolute in the utterance

function wavOf(pcm: Buffer, rate = SR): Buffer {
  const h = Buffer.alloc(44)
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}
function hintsToList(hints: string | undefined): string[] | undefined {
  if (!hints) return undefined
  try { return decodeURIComponent(hints).split(/[,\n]/).map((s) => s.trim()).filter(Boolean) } catch { return undefined }
}
/** Longest common word-prefix of two token lists (case/space-insensitive) — the LocalAgreement step. */
function agreedPrefix(a: Word[], b: Word[]): number {
  const norm = (w: string) => w.toLowerCase().replace(/[.,!?;:—–"»«]/g, "").trim()
  let i = 0
  while (i < a.length && i < b.length && norm(a[i]!.word) === norm(b[i]!.word) && norm(a[i]!.word)) i++
  return i
}

export function createVoiceStreamHandler(deps: { service: () => VoiceService; settings: () => VoiceSettings; log?: (m: string) => void }) {
  const log = deps.log ?? ((m: string) => console.log(m))

  /** Decode a PCM slice to word-timestamps on the self-hosted server (speaches verbose_json); `offsetSec` is added to each time. */
  async function decodeWords(settings: VoiceSettings, language: string | null, pcm: Buffer, offsetSec: number, prompt: string): Promise<Word[]> {
    const data = await openAiCompatibleSpeech.transcribeWords("local", {}, settings, { wav: wavOf(pcm), language, prompt })
    if (Array.isArray(data.words) && data.words.length) {
      return data.words.map((w) => ({ word: w.word, start: (w.start ?? 0) + offsetSec, end: (w.end ?? 0) + offsetSec }))
    }
    // No word timestamps: fall back to whole-text as one "word" spanning the slice (coarse, still usable).
    return (data.text ?? "").trim() ? [{ word: data.text!.trim(), start: offsetSec, end: offsetSec }] : []
  }

  return (ws: WebSocket, _identity: unknown) => {
    // Auth (device or lock-screen token) is enforced at the WS upgrade in http.ts before this runs.
    const started = Date.now()
    const chunks: Buffer[] = []
    let total = 0
    let config: StartConfig | null = null
    let eos = false
    let cancelled = false
    let finishing = false
    const abort = new AbortController()

    const send = (obj: unknown) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)) }
    const sendErr = (code: string) => { send({ type: "error", code }); try { ws.close() } catch { /* */ } }
    let lastPartialAt = 0
    const emitPartial = (text: string) => {
      const now = Date.now()
      if (now - lastPartialAt >= PARTIAL_MIN_INTERVAL_MS) { lastPartialAt = now; send({ type: "partial", text: cleanHeard(text) }) }
    }

    const settings = deps.settings()
    // The owner's own server is asked for (or nothing else is set up): the same rule as for a whole recording.
    const own = settings.asrEngine === "auto" || settings.asrEngine === "local"
    const tiny = own && tinyAsrUrl() !== null
    let dictation: TinyDictation | null = null
    let words: ReturnType<VoiceService["ownerWords"]> | null = null
    // Incremental decode needs the self-hosted server; without it the whole buffer goes through the service at eos.
    const selfHosted = !tiny && openAiCompatibleSpeech.configured("local", {}, settings, "asr")

    // ── LocalAgreement rolling decode (plain voice mode) ─────────────────────
    let committed: Word[] = []          // agreed, stable transcript
    let committedSec = 0                // audio (s) covered by `committed`
    let prev: Word[] = []               // last pass's tail words (for the agreement step)
    let passInFlight = false
    let lastPassAudioSec = 0

    const committedText = () => committed.map((w) => w.word).join(" ").replace(/\s+/g, " ").trim()

    async function decodeTail(final: boolean): Promise<void> {
      if (!selfHosted) return
      passInFlight = true
      try {
        const buf = Buffer.concat(chunks)
        const startByte = Math.max(0, Math.floor((committedSec - OVERLAP_SEC) * BYTES_PER_SEC) & ~1)
        const sliceOffsetSec = startByte / BYTES_PER_SEC
        lastPassAudioSec = buf.length / BYTES_PER_SEC
        const lang = config?.lang && config.lang !== "auto" ? config.lang : null
        const words = await decodeWords(settings, lang, buf.subarray(startByte), sliceOffsetSec, committedText())
        // Keep only words past the committed point (drop the re-decoded overlap).
        const fresh = words.filter((w) => w.start >= committedSec - 0.05)
        if (final) {
          committed = committed.concat(fresh)
          return
        }
        // Commit the prefix this pass and the previous one agree on.
        const n = agreedPrefix(prev, fresh)
        if (n > 0) {
          committed = committed.concat(fresh.slice(0, n))
          committedSec = committed.length ? committed[committed.length - 1]!.end : committedSec
          emitPartial(committedText())
        } else if (fresh.length) {
          emitPartial((committedText() + " " + fresh.map((w) => w.word).join(" ")).trim()) // tentative (uncommitted) tail
        }
        prev = fresh
      } finally {
        passInFlight = false
      }
    }

    // Driver: interim passes while streaming (one in flight), then a final tail decode at eos.
    async function driver(): Promise<void> {
      try {
        while (!cancelled && selfHosted) {
          const audioSec = total / BYTES_PER_SEC
          if (!eos && !passInFlight && audioSec - lastPassAudioSec >= INTERIM_MIN_NEW_SEC) {
            await decodeTail(false).catch((e) => log(`[voice] stream interim pass: ${e instanceof Error ? e.message : String(e)}`))
            continue
          }
          if (eos) { while (passInFlight) await new Promise((r) => setTimeout(r, 20)); break }
          await new Promise((r) => setTimeout(r, 100))
        }
      } catch (e) { log(`[voice] stream driver: ${e instanceof Error ? e.message : String(e)}`) }
    }
    let driverStarted = false
    const ensureDriver = () => {
      if (driverStarted || !(tiny || selfHosted)) return
      // Interim words are only for plain voice mode; lessons decode via the full
      // pronunciation pipeline on the buffered WAV at eos, so running interim passes would waste CPU.
      const p = config?.pronunciation
      const isLesson = Boolean(p && (("lesson" in p && p.lesson) || ("practice" in p && p.practice)))
      if (isLesson) return
      if (tiny) {
        driverStarted = true
        words = deps.service().ownerWords(hintsToList(config?.hints))
        dictation = openTinyDictation({ language: config?.lang, vocabulary: words.vocabulary, onPartial: (text) => { if (!finishing) emitPartial(text) } })
        for (const chunk of chunks) dictation?.push(chunk)
        return
      }
      driverStarted = true; void driver()
    }

    async function finalize(): Promise<void> {
      if (finishing || cancelled) return
      finishing = true
      const eosAt = Date.now()
      const audio = Buffer.concat(chunks)
      if (!audio.length) { sendErr(ERR.bad); return }
      const pron = config?.pronunciation
      const isLesson = Boolean(pron && (("lesson" in pron && pron.lesson) || ("practice" in pron && pron.practice)))
      try {
        if (isLesson) {
          const p = pron as { lesson?: string; accent?: "en-us" | "en-gb"; practice?: string; target?: string }
          const r = await deps.service().transcribeWithPronunciation({
            audio: wavOf(audio), mimeType: "audio/wav", language: config?.lang, hints: hintsToList(config?.hints),
            lesson: p.lesson ?? null, practice: p.practice ?? null, accent: p.accent, target: p.target,
            log: config?.log, async: true, signal: abort.signal,
          })
          send({ type: "final", ...r, asrMs: r.asrMs ?? (eosAt - started), msAfterEos: Date.now() - eosAt })
        } else {
          // Plain voice: finish the uncommitted tail via LocalAgreement, else batch-decode the whole buffer.
          let heardText = ""
          let detected: string | null = null
          if (dictation) {
            const heard = await dictation.finish()
            heardText = cleanHeard(words?.fix(heard?.text ?? "") ?? "")
            detected = heard?.language ?? null
          } else if (selfHosted) {
            try { await decodeTail(true); heardText = cleanHeard(committedText()) } catch (e) { log(`[voice] stream tail: ${e instanceof Error ? e.message : String(e)}`) }
          }
          let engine = "local"
          if (!heardText.trim()) {
            const r = await deps.service().transcribe({ audio: wavOf(audio), mimeType: "audio/wav", language: config?.lang, hints: hintsToList(config?.hints), signal: abort.signal })
            heardText = cleanHeard(r.text); engine = r.engine; detected = r.language
          }
          noteVoiceHeard(Date.now() - eosAt)
          const finalLang = config?.lang && config.lang !== "auto" ? config.lang : detected ?? "ru"
          send({ type: "final", text: heardText, heardText, messageText: heardText, language: finalLang, engine,
                 pronunciationId: null, pending: false, attempt: null, practiceLanguage: null, asrMs: eosAt - started, msAfterEos: Date.now() - eosAt })
        }
      } catch (e) {
        log(`[voice] stream finalize failed: ${e instanceof Error ? e.message : String(e)}`)
        sendErr(ERR.engine); return
      }
      try { ws.close() } catch { /* */ }
    }

    ws.on("message", (data, isBinary) => {
      if (cancelled || finishing) return
      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        total += buf.length
        chunks.push(buf)
        dictation?.push(buf)
        if (total > MAX_BYTES) { eos = true; void finalize() }
        return
      }
      let msg: { type?: string }
      try { msg = JSON.parse(String(data)) } catch { sendErr(ERR.bad); return }
      if (msg.type === "start") { config = msg as StartConfig; ensureDriver(); return }
      if (msg.type === "eos") { eos = true; void finalize(); return }
      if (msg.type === "cancel") { cancelled = true; abort.abort(); dictation?.close(); try { ws.close() } catch { /* */ } return }
    })
    ws.on("close", () => { cancelled = true; abort.abort(); dictation?.close() })
    ws.on("error", () => { cancelled = true; abort.abort(); dictation?.close() })
    void started
  }
}
