/**
 * Where and when the owner is, sent by a phone with an assistant turn. Lives
 * only in that turn (run input + a short system-prompt block); it is never
 * written to long-term memory.
 */
import { z } from "zod"

export const deviceContextSchema = z.object({
  location: z.object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
    accuracyM: z.number().nonnegative().max(1_000_000).optional(),
    city: z.string().max(200).optional(),
    region: z.string().max(200).optional(),
    country: z.string().max(200).optional(),
    /** When the fix was taken (ISO 8601 or Unix ms); the prompt shows its age. */
    fixedAt: z.union([z.string().max(64), z.number().int().nonnegative()]).optional(),
  }).optional(),
  /** Battery at send time. */
  battery: z.object({
    level: z.number().min(0).max(100),
    charging: z.boolean().optional(),
  }).optional(),
  /** ISO 8601 local time with offset, e.g. 2026-10-23T09:41:00+03:00 */
  localTime: z.string().max(64).optional(),
  /** IANA zone, e.g. Europe/Moscow */
  timeZone: z.string().max(64).optional(),
  /** BCP 47, e.g. ru-RU */
  locale: z.string().max(35).optional(),
  platform: z.enum(["android", "ios", "web", "desktop"]).or(z.string().max(32)).optional(),
  /** The user spoke this turn (the reply may be read aloud). */
  voice: z.boolean().optional(),
  /** Voice mode / TTS on: the reply is listened to (`isVoiceTurn`). */
  voiceMode: z.boolean().optional(),
  outputMode: z.enum(["voice", "text"]).optional(),
  /**
   * The phone is locked (assistant-only mode over the lock screen). The
   * server then gives the turn only the lock-screen tool allowlist.
   */
  locked: z.boolean().optional(),
  /**
   * English practice («Произношение / English» in voice mode): `practice` turns
   * the coaching rules on; `id` is the `pronunciationId` /voice/transcribe
   * returned for this utterance — the server then gives the assistant the
   * phone-level analysis of exactly what was said.
   */
  pronunciation: z.object({
    practice: z.boolean().optional(),
    id: z.string().max(64).optional(),
  }).strict().optional(),
}).strict()

export type DeviceContext = z.infer<typeof deviceContextSchema>

const clean = (value: string | undefined) => value?.replace(/[\r\n`]/g, " ").trim()

/**
 * Standing rules for turns sent from a phone (system prompt). Only stable
 * guidance lives here: the volatile values (time, place, battery) go into the
 * per-turn block of `formatTurnContextBlock`, so a resumed session never
 * reads them as current.
 */
export function formatDeviceContextBlock(context: DeviceContext | null | undefined): string {
  if (!context) return ""
  return [
    // i18n-ignore: text sent to the AI model, not shown in the interface
    "## Телефон пользователя",
    // i18n-ignore: text sent to the AI model, not shown in the interface
    "Сообщение отправлено с телефона пользователя. Его время, место и состояние — в блоке «Контекст хода» в начале этого сообщения; используй их и не спрашивай город или время.",
    context.location
      // i18n-ignore: text sent to the AI model, not shown in the interface
      ? "Погоду, время восхода, «что рядом» и т. п. определяй по координатам из блока «Контекст хода» (инструмент weather берёт их по умолчанию)."
      : "",
    ...(context.locked ? [] : [
      // i18n-ignore: text sent to the AI model, not shown in the interface
      "Телефон пользователя доступен через инструмент device_action: контакты, звонки, SMS, мессенджеры, будильники, таймеры, его календарь, музыка, громкость, фонарик, «Не беспокоить», навигация, камера, настройки, уведомления, батарея.",
      // i18n-ignore: text sent to the AI model, not shown in the interface
      "- Никогда не говори, что контакта, будильника или события нет, не спросив телефон (contacts.search, alarms.list, calendar.device.list).",
      // i18n-ignore: text sent to the AI model, not shown in the interface
      "- Делай, а не объясняй: «позвони маме» = contacts.search «мама» → phone.call с найденным номером. Если совпадений несколько — коротко спроси, кому именно.",
      // i18n-ignore: text sent to the AI model, not shown in the interface
      "- После действия коротко и прямо подтверди, что сделано на телефоне, без оговорок о подтверждении. Если телефон не ответил (no_response) или отказал — скажи это одной фразой.",
      // i18n-ignore: text sent to the AI model, not shown in the interface
      "- Напоминания о делах создавай инструментом reminders (они синхронизируются и придут уведомлением на все устройства).",
    ]),
  ].filter(Boolean).join("\n")
}

/** The reply will be heard (voice mode, the sheet with TTS on, a dictated turn). */
export function isVoiceTurn(context: DeviceContext | null | undefined): boolean {
  return Boolean(context && (context.voiceMode || context.outputMode === "voice" || (context.voice && context.outputMode !== "text")))
}

export const VOICE_DISPLAY_OPEN = "<display>"
export const VOICE_DISPLAY_CLOSE = "</display>"

/**
 * Speech tags shown text has removed: `<say emotion="…">…</say>` (the «Живой
 * голос» engine) and the lesson language tags `<en>…</en>` / `<en slow>…</en>`
 * / `<lang de>…</lang>` / `<lang de slow>…</lang>` (spoken by that language's
 * voice, slowly with `slow`).
 */
const SAY_TAG_RE = /<say\b[^>]*>|<\/say>|<en\b[^>]*>|<\/en>|<lang\b[^>]*>|<\/lang>/gi
// Non-verbal cues the «Живой голос» engine performs ([laughter]…); the engine keeps them, the bubble must not show them.
const NONVERBAL_TAG_RE = /\[(?:laughter|laugh|sigh|breath|cough|surprise-oh|question-ah|confirmation-en|dissatisfaction-hnn)\]/gi
export function stripSayTagsForDisplay(text: string): string {
  return text.replace(SAY_TAG_RE, "").replace(NONVERBAL_TAG_RE, "").replace(/[ \t]{2,}/g, " ").trim()
}

/**
 * An assistant message as any chat client shows or copies it: speech markup
 * gone (`<say>`, `<en>`, `<lang xx>`, non-verbal cues like [laughter]),
 * `<repeat>X</repeat>` → «X», a voice reply's `<display>` block merged with
 * its speech without repeating it. Code (fenced and inline) is left as written.
 */
export function displayText(text: string): string {
  if (!/<(?:say|en|lang|repeat|display)\b|\[(?:laughter|laugh|sigh|breath|cough|surprise-oh|question-ah|confirmation-en|dissatisfaction-hnn)\]/i.test(text)) return text
  const parts = text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
  const prose = (t: string) => t
    .replace(/<repeat>([\s\S]*?)<\/repeat>/gi, (_m, phrase: string) => `«${phrase.trim()}»`)
    .replace(SAY_TAG_RE, "").replace(NONVERBAL_TAG_RE, "").replace(/[ \t]{2,}/g, " ").replace(/ +([.,!?;:])/g, "$1")
  const cleaned = parts.map((part, i) => (i % 2 ? part : prose(part))).join("")
  if (!cleaned.includes(VOICE_DISPLAY_OPEN)) return cleaned.trim()
  return voiceBubbleText(cleaned)
}

export type VoiceSegment = { text: string; lang: string; slow?: true }

/**
 * Spoken segments of a reply: `lang` "default" for the usual voice, else the
 * language code whose voice speaks it (`<en>` → "en", `<lang de>` → "de").
 * `<repeat>` (the phrase to repeat) is in the lesson language: `repeatLang`,
 * else the language of the reply's last language tag, else English.
 */
export function voiceSegments(speak: string, options: { repeatLang?: string | null; keepSay?: boolean } = {}): VoiceSegment[] {
  const out: VoiceSegment[] = []
  // `keepSay`: the usual voice's text keeps its <say emotion> tags (the «Живой голос» engine reads them).
  const plain = (t: string) => (options.keepSay ? t.replace(/<\/?(?:en|lang)\b[^>]*>/gi, "").replace(/[ \t]{2,}/g, " ").trim() : stripSayTagsForDisplay(t))
  const re = /<(en|lang|repeat)\b([^>]*)>([\s\S]*?)<\/\1>/gi
  const langOf = (tag: string, attrs: string) => tag.toLowerCase() === "en" ? "en" : (attrs.match(/\b([a-z]{2})\b/i)?.[1] ?? "").toLowerCase()
  let repeatLang = options.repeatLang ?? null
  if (!repeatLang) {
    for (const m of speak.matchAll(re)) if (m[1]!.toLowerCase() !== "repeat") repeatLang = langOf(m[1]!, (m[2] ?? "").replace(/\bslow\b/i, "")) || repeatLang
  }
  let at = 0
  for (const m of speak.matchAll(re)) {
    const before = plain(speak.slice(at, m.index))
    if (before) out.push({ text: before, lang: "default" })
    const tag = m[1]!.toLowerCase()
    const attrs = m[2] ?? ""
    const slow = /\bslow\b/i.test(attrs)
    const lang = tag === "repeat" ? repeatLang || "en" : langOf(tag, attrs.replace(/\bslow\b/i, "")) || "default"
    const text = stripSayTagsForDisplay(m[3]!)
    if (text) out.push({ text, lang, ...(slow ? { slow: true as const } : {}) })
    at = m.index! + m[0].length
  }
  const rest = plain(speak.slice(at))
  if (rest) out.push({ text: rest, lang: "default" })
  return out
}

/** Words of the first clause spoken on its own before sentence chunking starts. */
export const FIRST_CLAUSE_MAX_WORDS = 5

/**
 * Where the next TTS chunk of a streaming voice reply ends (an index into
 * `text`, > `from`), or `from` when it is not ready yet. The first chunk of a
 * reply (`from === 0`) is a clause — up to its first comma/colon/dash, or
 * `FIRST_CLAUSE_MAX_WORDS` words — so the voice starts while the model is
 * still writing; after it, whole sentences (or lines). Never inside a lesson
 * language tag (`<en>…</en>`, `<lang xx>…</lang>`, `<repeat>…</repeat>`) or code;
 * `final` releases the rest.
 */
export function speechBoundary(text: string, from: number, final = false): number {
  const inside = (at: number) => {
    let depth = 0
    for (const m of text.slice(0, at).matchAll(/<(\/?)(en|lang|repeat)\b[^>]*>/gi)) depth += m[1] ? -1 : 1
    return depth > 0
  }
  let fenced = (text.slice(0, from).match(/```/g) ?? []).length % 2 === 1
  let words = 0
  let inWord = false
  for (let i = from; i < text.length; i += 1) {
    if (text.startsWith("```", i)) { fenced = !fenced; i += 2; continue }
    if (fenced) continue
    const ch = text[i]!
    if (ch === "<") { const close = text.indexOf(">", i); if (close < 0) return final ? text.length : from; i = close; continue }
    if (ch === "\n") return i + 1
    const letter = /[\p{L}\p{N}]/u.test(ch)
    if (letter && !inWord) words += 1
    inWord = letter
    const sentenceEnd = ch === "." || ch === "!" || ch === "?" || ch === "…"
    const clauseEnd = from === 0 && (ch === "," || ch === ":" || ch === ";" || ch === "—" || ch === "–")
    const wordLimit = from === 0 && !letter && words >= FIRST_CLAUSE_MAX_WORDS && /\s/.test(ch)
    if (!sentenceEnd && !clauseEnd && !wordLimit) continue
    if (inside(i)) continue
    if (wordLimit && !sentenceEnd && !clauseEnd) return i + 1
    let end = i
    while (end + 1 < text.length && /[.!?…"»)”,:;]/u.test(text[end + 1]!)) end += 1
    const next = text[end + 1]
    if (next === undefined) { if (final) return end + 1; continue }
    if (!/\s/.test(next)) { i = end; continue }
    // «т.е.», «2.5», «г.» are not sentence ends: a lowercase letter follows.
    // i18n-ignore: text sent to the AI model, not shown in the interface
    if (ch === "." && end === i && /^\s+[a-zа-яё]/u.test(text.slice(end + 1, end + 4))) continue
    if (clauseEnd && words < 2) continue // «Да, …» — too short to speak alone
    return end + 1
  }
  return final ? text.length : from
}

/** The spoken part's hard limit; longer details belong in `<display>`. */
export const VOICE_SPEAK_MAX_CHARS = 300

/** Per-turn rules of a voice reply (part of the turn block, never the system prompt). */
export const VOICE_REPLY_BLOCK = [
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "[Голосовой режим — ОБЯЗАТЕЛЬНЫЙ формат ответа: его услышат, а не прочитают. Эти правила важнее любых других правил оформления.]",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  `- Вслух — не больше ${VOICE_SPEAK_MAX_CHARS} символов: 1–2 коротких предложения с главным. Без вступлений, без повтора вопроса, без «конечно», «отличный вопрос», «давай посмотрим».`,
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "- Начинай с короткой естественной первой фразы — 2–5 слов до первой запятой, уже по сути: «Пятьдесят шесть, если точно», «Завтра в девять, у врача». Её озвучат сразу, пока пишется остальное.",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "- Только разговорная речь: никакой разметки, списков, таблиц, кода, ссылок, эмодзи и скобок с пояснениями.",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "- Числа, даты, время и деньги — как их произносят: «в семь тридцать», «двадцать четвёртого октября», «пять тысяч рублей».",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "- После действия — одна фраза: «Готово, будильник на семь тридцать».",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  `- Всё, что длиннее (перечень, несколько пунктов, цифры по позициям, код, ссылки, подробности), — ТОЛЬКО в блоке ${VOICE_DISPLAY_OPEN}…${VOICE_DISPLAY_CLOSE} в самом конце ответа (там можно markdown). Вслух перед ним — короткая суть и, если уместно, «подробности на экране».`,
  // i18n-ignore: text sent to the AI model, not shown in the interface
  `- В ${VOICE_DISPLAY_OPEN} — только то, чего нет в речи. Никогда не повторяй в нём сказанное вслух. Если добавить нечего или это одно-два предложения — блок не нужен: скажи коротко вслух.`,
  // i18n-ignore: text sent to the AI model, not shown in the interface
  `- Пример: «У тебя три долга, всего сорок две тысячи рублей. Подробности на экране.» затем ${VOICE_DISPLAY_OPEN}| Долг | Сумма |…${VOICE_DISPLAY_CLOSE}`,
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "- Приветствие и small talk («привет», «как дела?») — одна короткая живая реплика в тон и по времени суток из блока «Контекст хода». Не спрашивай про людей, дела и планы из памяти, не давай советов.",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  '- Выразительность (необязательно, только если «Живой голос»): шёпот — оберни короткий кусок в <say emotion="whisper">…</say>; смешок, вздох и т.п. — вставь тег в строку: [laughter], [sigh], [surprise-oh]. Очень умеренно: максимум один-два на ответ, только где это естественно. Остальные чувства передавай словами. Теги не произносятся дословно и не видны в тексте.',
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "[/Голосовой режим]",
].join("\n")

/** Repeated after the request (recency): the one line models must not miss. */
export const VOICE_REPLY_REMINDER =
  // i18n-ignore: text sent to the AI model, not shown in the interface
  `[Голосовой режим: вслух ≤${VOICE_SPEAK_MAX_CHARS} символов без разметки; подробности — в ${VOICE_DISPLAY_OPEN}…${VOICE_DISPLAY_CLOSE} в конце.]`

const SENTENCE = /[^.!?…]+(?:[.!?…]+["»”)]*|$)/g

/** The first `count` complete sentences (and whether that many were complete). */
function leadingSentences(text: string, count: number): { text: string; complete: boolean } {
  const sentences = (text.match(SENTENCE) ?? []).map((s) => s.trim()).filter(Boolean)
  const complete = sentences.filter((s) => /[.!?…]["»”)]*$/.test(s))
  const taken = complete.slice(0, count)
  return { text: taken.join(" "), complete: taken.length >= count }
}

function capSpeech(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(" ")
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:\s]+$/, "")}.`
}

/**
 * Split a (possibly still streaming) voice reply: `speak` is what TTS reads,
 * `display` what the chat shows (`speak` when there is none). `speakComplete`
 * turns true once nothing more will be spoken (the display block started, or
 * the overflow guard cut the speech), so TTS can finish early.
 *
 * Overflow guard: a reply longer than `VOICE_SPEAK_MAX_CHARS` without a
 * display block speaks only its first two sentences; the whole text becomes
 * the display.
 */
export function splitVoiceReply(text: string, options: { maxSpeakChars?: number } = {}): { speak: string; display: string | null; speakComplete: boolean } {
  const max = options.maxSpeakChars ?? VOICE_SPEAK_MAX_CHARS
  const open = text.indexOf(VOICE_DISPLAY_OPEN)
  if (open < 0) {
    // Hold back a partial «<disp…» at the end of a streaming chunk.
    const tail = text.lastIndexOf("<")
    const pending = (tail >= 0 && VOICE_DISPLAY_OPEN.startsWith(text.slice(tail)) ? text.slice(0, tail) : text).trim()
    // Keep <say> emotion tags in `speak` (the expressive engine reads them); never show them.
    if (pending.length <= max) return { speak: pending, display: /<(say|en|lang)\b/i.test(pending) ? stripSayTagsForDisplay(pending) : null, speakComplete: false }
    const lead = leadingSentences(pending, 2)
    return { speak: capSpeech(lead.text || pending, max), display: stripSayTagsForDisplay(pending), speakComplete: true }
  }
  const rest = text.slice(open + VOICE_DISPLAY_OPEN.length)
  const close = rest.indexOf(VOICE_DISPLAY_CLOSE)
  const display = stripSayTagsForDisplay((close < 0 ? rest : rest.slice(0, close)).trim())
  return { speak: capSpeech(text.slice(0, open).trim(), max), display: display || null, speakComplete: true }
}

/**
 * The stored form of a finished voice reply: unchanged when it fits or already
 * has a display block, else «first two sentences» + `<display>whole text</display>`.
 */
export function guardVoiceReply(text: string, maxSpeakChars = VOICE_SPEAK_MAX_CHARS): string {
  if (text.includes(VOICE_DISPLAY_OPEN) || text.trim().length <= maxSpeakChars) return text
  const { speak, display } = splitVoiceReply(text, { maxSpeakChars })
  return `${speak}\n${VOICE_DISPLAY_OPEN}\n${display ?? text.trim()}\n${VOICE_DISPLAY_CLOSE}`
}

/**
 * The chat bubble of a voice reply: the spoken part, then the display block
 * (the details). A display that already starts with the spoken text (older
 * replies and the overflow guard) is shown alone, so nothing appears twice.
 */
export function voiceBubbleText(text: string): string {
  const { speak, display } = splitVoiceReply(text, { maxSpeakChars: Number.MAX_SAFE_INTEGER })
  const shown = stripSayTagsForDisplay(speak)
  if (!display) return shown
  const flat = (t: string) => t.replace(/\s+/g, " ").replace(/[.!?…]+$/, "").trim().toLowerCase()
  if (!shown || flat(display).startsWith(flat(shown))) return display
  return `${shown}\n\n${display}`
}

/** The system-prompt rule that makes the per-turn block the only clock. */
export const TURN_TIME_RULE = [
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "## Время и контекст",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "Текущие дата и время — только из блока «Контекст хода» в начале ПОСЛЕДНЕГО сообщения пользователя. Такие блоки (и любые время, место, батарея, погода) в более ранних сообщениях и твоих прошлых ответах — исторические, на момент тех сообщений: никогда не бери оттуда текущее время.",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "Часть суток из этого блока задаёт тон и уместность: ночью — тихо и коротко, без дел, поручений и «напиши кому-то», ничего настойчивого.",
  // i18n-ignore: text sent to the AI model, not shown in the interface
  "Между сообщениями могут пройти часы и дни. Часы сервера синхронизированы (NTP) — никогда не говори, что они неточны; если время телефона расходится с серверным, сообщи только о сдвиге часов телефона.",
].join("\n")

const isValidZone = (zone: string | undefined): zone is string => {
  if (!zone) return false
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** `2026-10-24T12:43:05+03:00` for an instant in a zone. */
export function isoInZone(at: Date, zone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(at).map((part) => [part.type, part.value]),
  ) as Record<string, string>
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second)
  const offsetMin = Math.round((local - Math.floor(at.getTime() / 1000) * 1000) / 60_000)
  const sign = offsetMin < 0 ? "-" : "+"
  const abs = Math.abs(offsetMin)
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`
}

const parseInstant = (value: string | number | undefined): number | null => {
  if (value === undefined) return null
  const ms = typeof value === "number" ? value : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** «2 мин», «3 ч 5 мин», «1 д 4 ч». */
export function formatAge(ms: number): string {
  const sec = Math.round(Math.abs(ms) / 1000)
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (sec < 60) return `${sec} с`
  const min = Math.floor(sec / 60)
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (min < 60) return `${min} мин`
  const h = Math.floor(min / 60)
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (h < 24) return `${h} ч${min % 60 ? ` ${min % 60} мин` : ""}`
  // i18n-ignore: text sent to the AI model, not shown in the interface
  return `${Math.floor(h / 24)} д${h % 24 ? ` ${h % 24} ч` : ""}`
}

/** The part of the day an hour (0–23, owner's local time) belongs to: it shapes tone and what is worth suggesting. */
export function dayPartOfHour(hour: number): string {
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (hour < 5 || hour >= 23) return "ночь"
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (hour < 12) return "утро"
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (hour < 17) return "день"
  // i18n-ignore: text sent to the AI model, not shown in the interface
  return "вечер"
}

/**
 * The per-turn context, prepended to the user message of every hub turn (not
 * the system prompt): the server's "now" in the owner's zone with the weekday,
 * and what the phone sent WITH THIS TURN, each with its age. The header pins
 * it to its own message so the same text in a resumed transcript reads as
 * historical.
 */
export function formatTurnContextBlock(input: {
  now?: Date
  /** Owner zone when the phone sent none (latest device zone, server TZ). */
  fallbackTimeZone?: string | null
  deviceContext?: DeviceContext | null
}): string {
  const now = input.now ?? new Date()
  const context = input.deviceContext ?? null
  const zone = [context?.timeZone, input.fallbackTimeZone ?? undefined, "UTC"].find(isValidZone)!
  const nowIso = isoInZone(now, zone)
  const weekday = new Intl.DateTimeFormat("ru-RU", { timeZone: zone, weekday: "long" }).format(now)
  const lines = [
    // i18n-ignore: text sent to the AI model, not shown in the interface
    `[Контекст хода — на момент ЭТОГО сообщения, ${nowIso}]`,
    // i18n-ignore: text sent to the AI model, not shown in the interface
    `- Сейчас (часы сервера, синхронизированы): ${nowIso}, ${weekday}, часовой пояс ${zone}. Это текущее время.`,
    // i18n-ignore: text sent to the AI model, not shown in the interface
    `- Часть суток у владельца: ${dayPartOfHour(Number(nowIso.slice(11, 13)))} (${nowIso.slice(11, 16)}, ${weekday}). Тон и предложения — под это время.`,
  ]
  if (context?.localTime) {
    const sent = parseInstant(context.localTime)
    const drift = sent === null ? "" : Math.abs(now.getTime() - sent) < 90_000
      // i18n-ignore: text sent to the AI model, not shown in the interface
      ? " (совпадает с сервером)"
      : now.getTime() >= sent
        // i18n-ignore: text sent to the AI model, not shown in the interface
        ? ` (отправлено ${formatAge(now.getTime() - sent)} назад или часы телефона отстают)`
        // i18n-ignore: text sent to the AI model, not shown in the interface
        : ` (часы телефона спешат на ${formatAge(sent - now.getTime())})`
    // i18n-ignore: text sent to the AI model, not shown in the interface
    lines.push(`- Время телефона при отправке этого сообщения: ${clean(context.localTime)}${drift}`)
  }
  if (context?.location) {
    const place = [clean(context.location.city), clean(context.location.region), clean(context.location.country)].filter(Boolean).join(", ")
    const coords = `${context.location.lat.toFixed(4)}, ${context.location.lon.toFixed(4)}`
    // i18n-ignore: text sent to the AI model, not shown in the interface
    const accuracy = context.location.accuracyM !== undefined ? ` (±${Math.round(context.location.accuracyM)} м)` : ""
    const fixedAt = parseInstant(context.location.fixedAt)
    // i18n-ignore: text sent to the AI model, not shown in the interface
    const age = fixedAt === null ? "" : `, определено ${formatAge(now.getTime() - fixedAt)} назад`
    // i18n-ignore: text sent to the AI model, not shown in the interface
    lines.push(`- Местоположение: ${place ? `${place}; ` : ""}координаты ${coords}${accuracy}${age}`)
  }
  if (context?.battery) {
    // i18n-ignore: text sent to the AI model, not shown in the interface
    lines.push(`- Батарея: ${Math.round(context.battery.level)}%${context.battery.charging ? ", заряжается" : ""}`)
  }
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (context?.locale) lines.push(`- Язык устройства: ${clean(context.locale)}`)
  // i18n-ignore: text sent to the AI model, not shown in the interface
  if (context?.platform) lines.push(`- Устройство: телефон (${clean(String(context.platform))})`)
  if (context && !context.localTime && !context.location) {
    // i18n-ignore: text sent to the AI model, not shown in the interface
    lines.push("- Телефон не прислал время и место с этим сообщением; более ранние значения устарели.")
  }
  // i18n-ignore: text sent to the AI model, not shown in the interface
  lines.push("[/Контекст хода]")
  if (isVoiceTurn(context)) lines.push(VOICE_REPLY_BLOCK)
  return lines.join("\n")
}
