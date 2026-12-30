/**
 * TinyASR, the deployment's own speech recogniser (deploy/tinyasr): 75 languages in small models on the CPU, tens of
 * milliseconds a phrase. Two ways in: a whole recording (`transcribeTiny`) and live dictation (`openTinyDictation`),
 * where the words come while the owner is still talking.
 *
 * Unlike whisper it takes no prompt but a list of hotwords, so the owner's vocabulary goes there as it is.
 */
import { WebSocket } from "ws"
import { ownerUiLocale } from "../i18n"
import { cleanText, languageMode, type FetchLike, type TranscribeResult } from "./speech-shared"
import { normalizeTerms } from "./vocabulary"

const TIMEOUT_MS = 60_000
/** Words of any Gora chat that a Russian sentence has in English: without them «pull request» becomes «пулей квест». */
const COMMON_TERMS = [
  "Gora", "GitHub", "pull request", "merge", "commit", "review", "main", "deploy", "Docker", "API", "backend", "frontend", "README", "Telegram",
  "Claude", "Codex", "Kimi", "OpenAI", "Android", "iOS", "Mac", "Rust", "TypeScript", "Python",
]

/** Its address; null = not deployed. */
export const tinyAsrUrl = (env: NodeJS.ProcessEnv = process.env): string | null =>
  env.GORA_VOICE_TINYASR_URL?.match(/^https?:\/\//) ? env.GORA_VOICE_TINYASR_URL.replace(/\/+$/, "") : null

/** What to listen for. Mixed speech is Russian with English words, which the hotwords keep in English. */
function spoken(language: string | undefined): { language: string; prefer: string[] } {
  const mode = languageMode(language)
  if (mode.kind === "auto") return { language: "", prefer: [ownerUiLocale(), "en"] }
  return { language: mode.kind === "mixed" ? "ru" : mode.code, prefer: [] }
}

const hotwordsOf = (vocabulary: string[]) => normalizeTerms([...vocabulary, ...COMMON_TERMS])

/** Null when it is not deployed, has no such language, is down or heard nothing: the caller then asks the next recogniser. */
export async function transcribeTiny(
  input: { blob: Blob; name: string; language?: string; vocabulary: string[] }, fetchImpl: FetchLike, signal?: AbortSignal,
): Promise<TranscribeResult | null> {
  const base = tinyAsrUrl()
  if (!base) return null
  try {
    const { language, prefer } = spoken(input.language)
    const form = new FormData()
    form.append("file", input.blob, input.name)
    if (language) form.append("language", language)
    if (prefer.length) form.append("prefer", prefer.join(","))
    form.append("hotwords", hotwordsOf(input.vocabulary).join("\n"))
    const limit = AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetchImpl(`${base}/v1/audio/transcriptions`, { method: "POST", body: form, signal: signal ? AbortSignal.any([signal, limit]) : limit })
    if (!response.ok) throw new Error(String(response.status))
    const heard = (await response.json()) as { text?: string; language?: string }
    const text = cleanText(heard.text ?? "")
    return text ? { text, language: heard.language || language || "und", engine: "local", model: "tinyasr" } : null
  } catch (error) {
    if (signal?.aborted) throw error
    console.log(`[voice] TinyASR did not take the recording: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export interface TinyDictation {
  /** PCM16 mono 16 kHz. */
  push: (pcm: Buffer) => void
  /** The whole text once the last words are in; null = it failed, the caller decodes the recording another way. */
  finish: () => Promise<{ text: string; language: string } | null>
  close: () => void
}

/** Live dictation. Null when it is not deployed. Audio pushed before the connection is up waits for it. */
export function openTinyDictation(input: { language?: string; vocabulary: string[]; onPartial: (text: string) => void }): TinyDictation | null {
  const base = tinyAsrUrl()
  if (!base) return null
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/v1/stream`, { handshakeTimeout: 5_000, perMessageDeflate: false })
  let settle: (value: { text: string; language: string } | null) => void = () => {}
  const done = new Promise<{ text: string; language: string } | null>((resolve) => { settle = resolve })
  let waiting: Array<Buffer | string> | null = []
  const send = (data: Buffer | string) => {
    if (waiting) waiting.push(data)
    else if (socket.readyState === WebSocket.OPEN) socket.send(data)
  }
  socket.on("open", () => {
    const { language, prefer } = spoken(input.language)
    socket.send(JSON.stringify({ type: "start", language, prefer, hotwords: hotwordsOf(input.vocabulary) }))
    const queued = waiting ?? []
    waiting = null
    for (const data of queued) socket.send(data)
  })
  socket.on("message", (data) => {
    let message: { type?: string; text?: string; language?: string; code?: string }
    try { message = JSON.parse(String(data)) } catch { return }
    if (message.type === "partial") input.onPartial(cleanText(message.text ?? ""))
    else if (message.type === "final") settle({ text: cleanText(message.text ?? ""), language: message.language ?? "und" })
    else settle(null)
  })
  socket.on("error", (error) => { console.log(`[voice] TinyASR dictation: ${error.message}`); settle(null) })
  socket.on("close", () => settle(null))
  return {
    push: send,
    finish: () => {
      send(JSON.stringify({ type: "eos" }))
      const limit = setTimeout(() => settle(null), 5_000)
      return done.finally(() => clearTimeout(limit))
    },
    close: () => { settle(null); socket.terminate() },
  }
}
