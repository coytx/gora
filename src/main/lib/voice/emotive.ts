/**
 * «Живой голос» helpers: emotion-tagged spoken text for the expressive TTS engine
 * (Chatterbox sidecar). The model may wrap spoken segments in `<say emotion="warm">…</say>`;
 * the emotive engine routes each segment to its emotion, every other engine (Piper, …)
 * speaks the plain text, and the UI shows the text with the tags removed.
 *
 * On CPU this engine is NOT real time (RTF ~2.5), so the caller streams the first
 * segment as soon as it is ready and, if generation can't keep pace with playback,
 * finishes the reply in the default Piper voice.
 */

/** Emotions the sidecar understands; anything else maps to neutral. */
export const EMOTIVE_EMOTIONS = ["neutral", "warm", "happy", "excited", "sad", "calm", "whisper", "surprised", "serious", "tender"] as const
export type EmotiveEmotion = (typeof EMOTIVE_EMOTIONS)[number]
export function normalizeEmotion(value: string | null | undefined): EmotiveEmotion {
  const v = (value ?? "").trim().toLowerCase()
  return (EMOTIVE_EMOTIONS as readonly string[]).includes(v) ? (v as EmotiveEmotion) : "neutral"
}

const SAY_TAG = /<say\b[^>]*>|<\/say>/gi
const SAY_OPEN_EMOTION = /<say\b[^>]*\bemotion\s*=\s*["']?([a-zA-Z]+)["']?[^>]*>/i

/** Text with every `<say …>`/`</say>` tag removed — for display and for engines without emotion. */
export function stripSayTags(text: string): string {
  return text.replace(SAY_TAG, "").replace(/\s+/g, " ").trim()
}

export interface EmotiveSegment { text: string; emotion: EmotiveEmotion }

/**
 * Split text into spoken segments carrying an emotion. Text inside `<say emotion="x">…</say>`
 * gets that emotion; text outside any tag is "neutral". Tags are removed from the spoken text.
 */
export function parseSaySegments(text: string): EmotiveSegment[] {
  const out: EmotiveSegment[] = []
  const push = (t: string, e: EmotiveEmotion) => { const s = t.replace(/\s+/g, " ").trim(); if (s) out.push({ text: s, emotion: e }) }
  let rest = text
  let guard = 0
  while (rest && guard++ < 1000) {
    const open = rest.match(/<say\b[^>]*>/i)
    if (!open || open.index === undefined) { push(rest, "neutral"); break }
    if (open.index > 0) push(rest.slice(0, open.index), "neutral")
    const after = rest.slice(open.index + open[0].length)
    const close = after.match(/<\/say>/i)
    const emotion = normalizeEmotion(open[0].match(SAY_OPEN_EMOTION)?.[1])
    if (!close || close.index === undefined) { push(after, emotion); break }
    push(after.slice(0, close.index), emotion)
    rest = after.slice(close.index + close[0].length)
  }
  return out.length ? out : (text.trim() ? [{ text: stripSayTags(text), emotion: "neutral" }] : [])
}

/** gender from an emotive voice id ("emotive-male" → male, else female). */
export function emotiveGender(voice: string | null | undefined): "male" | "female" {
  return /male/i.test(voice ?? "") && !/female/i.test(voice ?? "") ? "male" : "female"
}

/**
 * OmniVoice voice-design per built-in voice: a constant `instruct` (gender + age + pitch) so the four
 * named Russian voices stay distinct and natural, plus the two generic «Живой голос» voices. The
 * sidecar is seeded with `voiceSeed(id)` before each sentence so a design sounds like the SAME speaker
 * every time (no drift). Руслан is a deep/mature male, not «elderly» (that reads as a novelty voice).
 */
export const OMNIVOICE_DESIGNS: Record<string, string> = {
  "ru_RU-irina-medium": "female, middle-aged",
  "ru_RU-dmitri-medium": "male, middle-aged, low pitch",
  "ru_RU-denis-medium": "male, young adult",
  "ru_RU-ruslan-medium": "male, very low pitch",
  // Bare aliases (GORA_VOICE_TTS_VOICE defaults to «irina» without the ru_RU-…-medium id) so the
  // owner's DEFAULT voice is OmniVoice too — every voice is OmniVoice, per the owner's decision.
  irina: "female, middle-aged",
  dmitri: "male, middle-aged, low pitch",
  denis: "male, young adult",
  ruslan: "male, very low pitch",
  "emotive-female": "female, middle-aged",
  "emotive-male": "male",
}

/** Words of the lead clause spoken first, fast, so the voice starts under ~1 s. */
export const EMOTIVE_FIRST_CLAUSE_WORDS = 5

/**
 * Split off a short lead clause from the first sentence — up to its first comma/colon/dash, or
 * EMOTIVE_FIRST_CLAUSE_WORDS words — so the sidecar can synth it at a low num_step and first sound
 * lands fast. Returns [lead, rest] (rest may be ""), or [text] when there's nothing worth splitting.
 */
export function firstClauseSplit(text: string): string[] {
  const t = text.trim()
  const clause = t.match(/^(.{2,}?[,:;—–])\s+(\S.*)$/)
  if (clause && clause[1]!.split(/\s+/).length <= EMOTIVE_FIRST_CLAUSE_WORDS + 2) return [clause[1]!.trim(), clause[2]!.trim()]
  const words = t.split(/\s+/)
  if (words.length > EMOTIVE_FIRST_CLAUSE_WORDS + 3) {
    return [words.slice(0, EMOTIVE_FIRST_CLAUSE_WORDS).join(" "), words.slice(EMOTIVE_FIRST_CLAUSE_WORDS).join(" ")]
  }
  return [t]
}

/** The OmniVoice instruct for a built-in voice id, or null if it isn't a designed voice. */
export function omnivoiceDesign(voice: string | null | undefined): string | null {
  return (voice && OMNIVOICE_DESIGNS[voice]) || null
}

/** A built-in voice id that «Живой голос» (OmniVoice) should voice directly (not Piper). */
export function voiceUsesOmnivoice(voice: string | null | undefined): boolean {
  // Only the voices chosen as expressive: on a CPU OmniVoice speaks about twice slower than real time (4 s to the first sound),
  // the fast engine answers in 0.1-0.3 s. The named Russian voices and the default are the fast ones, as in a live talk
  // (a spoken reply must start at once). Their designs above stay for whoever picks «Живой голос».
  return Boolean(voice && (voice.startsWith("emotive-") || voice.startsWith("clone-")))
}

/** Stable per-voice RNG seed (hash of the id) so a seeded voice-design is reproducible. */
export function voiceSeed(voice: string | null | undefined): number {
  let h = 7
  for (const ch of voice ?? "default") h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0
  return h
}

/** Split into sentences (keeps terminal punctuation). */
export function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?…])\s+/).map((s) => s.trim()).filter(Boolean)
}
