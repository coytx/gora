/**
 * Language lessons (English first; any of LESSON_LANGUAGES): a dedicated hub
 * sub-chat per language («English», «Deutsch», …) so practice never mixes
 * into the life chat, and the lesson's state beside it in `hub_runtime`
 * (`english_lesson:<subChatId>` for every language — the key predates the
 * others): the language, the learner's level, this session's plan (3–5 items:
 * a sound, its words, a phrase), tries per phrase and the end-of-lesson
 * summaries.
 *
 * The phrase to repeat is the last `<repeat>…</repeat>` the assistant wrote in
 * the lesson sub-chat, the previous phrase the one before it — read from the
 * transcript, so the server knows the target even when the phone sends none.
 */
import type Database from "better-sqlite3"
import { kv } from "../db/kv"
import { tm } from "../i18n"
import { z } from "zod"
import { createId } from "../db/utils"
import type { AttemptDecision } from "./pronunciation-attempt"
import type { PronunciationResult } from "./pronunciation"
import { recordLessonSummary } from "./pronunciation-log"
import { DEFAULT_LESSON_LANGUAGE, LESSON_LANGUAGES, lessonLanguage, lessonLanguageLabel, lessonTag, type LessonLanguage } from "../../../shared/lesson-languages"
import { transcriptsSync } from "../transcripts/store"

export const ENGLISH_LESSON_NAME = "English"
/** The owner's lesson sub-chat per language (English keeps its original key). */
const ownerKey = (language: string) => (language === "en" ? "english_lesson" : `language_lesson:${language}`)
const stateKey = (subChatId: string) => `english_lesson:${subChatId}`
/** A lesson left this long starts a new session (same level, new plan). */
const SESSION_IDLE_MS = 3 * 60 * 60_000
/** Below this an attempt counts as a failed try. */
export const PASS_SCORE = 75
/** Failed tries on one phrase before the lesson moves on. */
export const MAX_FAILED_TRIES = 3

export type LessonItemStatus = "todo" | "active" | "done" | "later" | "skipped"
export type LessonItem = { sound: string; words: string[]; phrase: string; status: LessonItemStatus }
export type PhraseStats = { tries: number; fails: number; best: number | null; last: number | null; lastAt: number }
export type LessonSession = {
  id: string
  startedAt: number
  lastAt: number
  plan: LessonItem[]
  phrases: Record<string, PhraseStats>
  /** The latest utterance and what it was. */
  last: { at: number; kind: AttemptDecision["kind"]; reason?: string; against: AttemptDecision["against"]; phrase: string | null; score: number | null } | null
}
export type LessonSummary = { at: number; improved: string; drill: string; items: Array<{ sound: string; status: LessonItemStatus }> }
export type LessonState = {
  subChatId: string
  /** The language taught (absent in lessons from before languages: English). */
  language?: string
  createdAt: number
  /** false: a QA lesson — summaries never reach the owner's progress log. */
  log: boolean
  level: { label: string; note: string | null; at: number } | null
  session: LessonSession | null
  history: LessonSummary[]
}

const readKey = <T>(sqlite: Database.Database, key: string): T | null => kv.getJson<T>(key, sqlite)

const writeKey = (sqlite: Database.Database, key: string, value: unknown): void => kv.setJson(key, value, sqlite)

export function readLesson(sqlite: Database.Database, subChatId: string | null | undefined): LessonState | null {
  if (!subChatId) return null
  try {
    return readKey<LessonState>(sqlite, stateKey(subChatId))
  } catch {
    return null
  }
}

function writeLesson(sqlite: Database.Database, state: LessonState) {
  writeKey(sqlite, stateKey(state.subChatId), state)
}

/** The lesson's language (English for lessons from before languages). */
export function lessonLanguageOf(state: LessonState | null | undefined): LessonLanguage {
  return lessonLanguage(state?.language) ?? lessonLanguage(DEFAULT_LESSON_LANGUAGE)!
}

export function isLessonSubChat(sqlite: Database.Database, subChatId: string | null | undefined): boolean {
  return readLesson(sqlite, subChatId) !== null
}

function newSession(now: number): LessonSession {
  return { id: createId(), startedAt: now, lastAt: now, plan: [], phrases: {}, last: null }
}

/** The session in use: the current one, or a new one after a long break. */
function liveSession(state: LessonState, now: number): LessonSession {
  if (!state.session || now - state.session.lastAt > SESSION_IDLE_MS) state.session = newSession(now)
  return state.session
}

/**
 * Open the lesson in a language: the owner's hub sub-chat for it («English»,
 * «Deutsch», … — created on first use), or `subChatId` when given (a QA lesson
 * in a throwaway hub sub-chat). A lesson idle for hours starts a new session.
 */
export function openLesson(sqlite: Database.Database, input: { subChatId?: string | null; language?: string | null; log?: boolean; now?: number } = {}): {
  chatId: string; subChatId: string; name: string; language: string; created: boolean; newSession: boolean; state: LessonState
} {
  const now = input.now ?? Date.now()
  if (input.language && !lessonLanguage(input.language)) throw new Error(tm("srvVoice.errors.lessonLanguageUnsupported", { language: input.language }))
  const lang = lessonLanguage(input.language) ?? lessonLanguage(DEFAULT_LESSON_LANGUAGE)!
  let subChatId = input.subChatId ?? readKey<{ subChatId: string }>(sqlite, ownerKey(lang.code))?.subChatId ?? null
  let row = subChatId
    ? sqlite.prepare(`SELECT s.id, s.chat_id AS chatId, s.name, c.kind FROM sub_chats s JOIN chats c ON c.id = s.chat_id WHERE s.id = ?`).get(subChatId) as
      { id: string; chatId: string; name: string | null; kind: string | null } | undefined
    : undefined
  if (input.subChatId && (!row || row.kind !== "hub")) throw new Error(tm("srvVoice.errors.lessonHubOnly"))
  let created = false
  if (!row) {
    const hub = sqlite.prepare(`SELECT id FROM chats WHERE kind = 'hub' AND archived_at IS NULL ORDER BY created_at ASC LIMIT 1`).get() as { id: string } | undefined
    if (!hub) throw new Error(tm("srvVoice.errors.noHubChat"))
    subChatId = createId()
    const seconds = Math.floor(now / 1000)
    sqlite.prepare(`INSERT INTO sub_chats (id, name, chat_id, mode, created_at, updated_at) VALUES (?, ?, ?, 'agent', ?, ?)`)
      .run(subChatId, lang.native, hub.id, seconds, seconds)
    row = { id: subChatId, chatId: hub.id, name: lang.native, kind: "hub" }
    created = true
    writeKey(sqlite, ownerKey(lang.code), { subChatId })
  }
  const existing = readLesson(sqlite, row.id)
  const state = existing ?? { subChatId: row.id, language: lang.code, createdAt: now, log: input.log ?? true, level: null, session: null, history: [] }
  if (!state.language) state.language = existing ? DEFAULT_LESSON_LANGUAGE : lang.code
  if (input.log === false) state.log = false
  const before = state.session?.id
  liveSession(state, now)
  writeLesson(sqlite, state)
  return { chatId: row.chatId, subChatId: row.id, name: row.name ?? lang.native, language: state.language, created, newSession: before !== state.session!.id, state }
}

/** The supported lesson languages for a picker, with the owner's lesson sub-chat in each (if opened). */
export function listLessonLanguages(sqlite: Database.Database) {
  return LESSON_LANGUAGES.map((l) => ({
    code: l.code, name: lessonLanguageLabel(l.code, tm), native: l.native, phonemes: l.phonemes, voices: l.voices,
    tag: lessonTag(l.code).open, subChatId: readKey<{ subChatId: string }>(sqlite, ownerKey(l.code))?.subChatId ?? null,
  }))
}

// ── targets from the transcript ──────────────────────────────────────────

const REPEAT_RE = /<repeat>([\s\S]*?)<\/repeat>/gi

/** The phrases the assistant asked to repeat, oldest first (distinct in a row). */
export function repeatPhrases(messages: unknown[]): string[] {
  const phrases: string[] = []
  for (const message of messages) {
    const m = message as { role?: string; parts?: Array<{ type?: string; text?: unknown }> }
    if (m?.role !== "assistant" || !Array.isArray(m.parts)) continue
    for (const part of m.parts) {
      if (part?.type !== "text" || typeof part.text !== "string") continue
      for (const match of part.text.matchAll(REPEAT_RE)) {
        const phrase = match[1]!.replace(/\s+/g, " ").trim()
        if (phrase && phrases.at(-1)?.toLowerCase() !== phrase.toLowerCase()) phrases.push(phrase)
      }
    }
  }
  return phrases
}

/** The current and previous phrase to repeat in a lesson sub-chat. */
export function lessonTargets(sqlite: Database.Database, subChatId: string): { target: string | null; previous: string | null } {
  const phrases = repeatPhrases(transcriptsSync(sqlite).tail(subChatId, 40))
  return { target: phrases.at(-1) ?? null, previous: phrases.at(-2) ?? null }
}

// ── attempts ─────────────────────────────────────────────────────────────

const phraseKey = (phrase: string) => phrase.toLowerCase().replace(/[^\p{L}' ]/gu, "").replace(/\s+/g, " ").trim()

/** Count the utterance in the session: tries and fails per phrase, the plan item it belongs to. */
export function noteLessonUtterance(sqlite: Database.Database, subChatId: string, input: {
  decision: AttemptDecision; phrase: string | null; result: PronunciationResult | null; now?: number
}): LessonState | null {
  const state = readLesson(sqlite, subChatId)
  if (!state) return null
  const now = input.now ?? Date.now()
  const session = liveSession(state, now)
  session.lastAt = now
  const score = input.decision.kind === "attempt" ? input.result?.overall.score ?? null : null
  session.last = { at: now, kind: input.decision.kind, reason: input.decision.reason, against: input.decision.against, phrase: input.phrase, score }
  if (input.decision.kind === "attempt" && input.phrase && score != null) {
    const key = phraseKey(input.phrase)
    const stats = session.phrases[key] ?? { tries: 0, fails: 0, best: null, last: null, lastAt: now }
    stats.tries += 1
    if (score < PASS_SCORE) stats.fails += 1
    stats.best = Math.max(stats.best ?? 0, score)
    stats.last = score
    stats.lastAt = now
    session.phrases[key] = stats
    const item = session.plan.find((i) => phraseKey(i.phrase) === key)
    if (item && item.status === "todo") item.status = "active"
  }
  writeLesson(sqlite, state)
  return state
}

export function phraseStats(state: LessonState | null, phrase: string | null): PhraseStats | null {
  if (!state?.session || !phrase) return null
  return state.session.phrases[phraseKey(phrase)] ?? null
}

// ── the english_lesson tool ──────────────────────────────────────────────

export const LANGUAGE_LESSON_TOOL_NAME = "language_lesson"
/** The English-only name from before languages, still registered. */
export const ENGLISH_LESSON_TOOL_NAME = "english_lesson"
export const LANGUAGE_LESSON_TOOL_DESCRIPTION = [
  `Language lesson (pronunciation practice; languages: ${LESSON_LANGUAGES.map((l) => `${l.code} ${l.native}`).join(", ")}). open (language, default en): start or continue the lesson in its own chat («English», «Deutsch», …) — call it when the user wants to learn/practise a language in the main chat (the phone opens that chat; say one short line, don't start the lesson here).`,
  "In the lesson chat: status; level (label A1–C2 or a short phrase, note) after the quick level check; plan (items: 3–5 of {sound, words[], phrase}); item (index, status done|later|skipped|active); finish (improved, drill — one line each) at the end of the lesson.",
].join(" ")
export const ENGLISH_LESSON_TOOL_DESCRIPTION = LANGUAGE_LESSON_TOOL_DESCRIPTION
export const languageLessonToolShape = {
  action: z.enum(["open", "status", "level", "plan", "item", "finish"]),
  language: z.string().max(8).optional(),
  label: z.string().max(80).optional(),
  note: z.string().max(300).optional(),
  items: z.array(z.object({ sound: z.string().max(40), words: z.array(z.string().max(40)).max(8), phrase: z.string().max(120) })).max(6).optional(),
  index: z.number().int().min(0).max(10).optional(),
  status: z.enum(["done", "later", "skipped", "active"]).optional(),
  improved: z.string().max(300).optional(),
  drill: z.string().max(300).optional(),
}
export const englishLessonToolShape = languageLessonToolShape

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean }
const ok = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] })
const fail = (message: string): ToolResult => ({ content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true })

function view(state: LessonState) {
  const s = state.session
  return {
    language: lessonLanguageOf(state).code,
    level: state.level?.label ?? null,
    plan: s?.plan.map((item, index) => ({ index, ...item })) ?? [],
    phrases: s ? Object.entries(s.phrases).map(([phrase, st]) => ({ phrase, tries: st.tries, fails: st.fails })) : [],
    lastLesson: state.history.at(-1) ?? null,
  }
}

export function createLanguageLessonToolHandler(context: { subChatId?: string | null; requestId?: string }, sqlite: () => Database.Database) {
  return async (raw: unknown): Promise<ToolResult> => {
    try {
      const args = z.object(languageLessonToolShape).parse(raw)
      const db = sqlite()
      const here = context.subChatId ?? context.requestId?.split(":")[0] ?? null
      if (args.action === "open") {
        const current = here ? readLesson(db, here) : null
        if (current && (!args.language || lessonLanguage(args.language)?.code === lessonLanguageOf(current).code)) {
          return ok({ status: "already_in_lesson", ...view(openLesson(db, { subChatId: here }).state) })
        }
        const opened = openLesson(db, { language: args.language })
        return ok({
          status: "opened", open: { chatId: opened.chatId, subChatId: opened.subChatId, name: opened.name, language: opened.language },
          // i18n-ignore: prompt / tool result for the AI model
          note: `Урок идёт в отдельном чате «${opened.name}»; телефон откроет его. Здесь скажи одну короткую фразу и не начинай урок в этом чате.`,
        })
      }
      const state = readLesson(db, here)
      // i18n-ignore: prompt / tool result for the AI model
      if (!state) return fail("Это не чат урока. Вызови language_lesson open (language) — урок идёт в отдельном чате языка.")
      const now = Date.now()
      const session = liveSession(state, now)
      switch (args.action) {
        case "status": break
        case "level":
          // i18n-ignore: prompt / tool result for the AI model
          if (!args.label) return fail("Нужен label")
          state.level = { label: args.label, note: args.note ?? null, at: now }
          break
        case "plan":
          // i18n-ignore: prompt / tool result for the AI model
          if (!args.items?.length) return fail("Нужны items: 3–5 пунктов {sound, words, phrase}")
          session.plan = args.items.slice(0, 5).map((i) => ({ ...i, status: "todo" as const }))
          break
        case "item": {
          const item = args.index != null ? session.plan[args.index] : undefined
          // i18n-ignore: prompt / tool result for the AI model
          if (!item || !args.status) return fail("Нужны index существующего пункта и status")
          item.status = args.status
          break
        }
        case "finish": {
          // i18n-ignore: prompt / tool result for the AI model
          if (!args.improved || !args.drill) return fail("Нужны improved и drill — по одной строке")
          const summary: LessonSummary = { at: now, improved: args.improved, drill: args.drill, items: session.plan.map((i) => ({ sound: i.sound, status: i.status })) }
          state.history = [...state.history, summary].slice(-20)
          if (state.log) recordLessonSummary(db, summary)
          state.session = null
          writeLesson(db, state)
          return ok({ status: "finished", summary })
        }
      }
      writeLesson(db, state)
      return ok({ status: "ok", ...view(state) })
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  }
}

export const createEnglishLessonToolHandler = createLanguageLessonToolHandler

// ── the lesson's turn block ──────────────────────────────────────────────

/** The lesson structure for a language (tool calls by their current name). */
export function lessonRules(lang: LessonLanguage): string {
  return [
    // i18n-ignore: prompt / tool result for the AI model
    `## Урок: ${lang.name.toLowerCase()} язык (этот чат — урок)`,
    // i18n-ignore: prompt / tool result for the AI model
    "Структура урока:",
    // i18n-ignore: prompt / tool result for the AI model
    "- Нет уровня в «Состоянии урока» → быстрая проверка уровня: две короткие фразы для повтора, по одной за ход (простая, затем посложнее). После них — language_lesson level.",
    // i18n-ignore: prompt / tool result for the AI model
    `- Нет плана → language_lesson plan: 3–5 пунктов {sound, words, phrase} из повторяющихся ошибок «Прогресса» и проверки уровня. Трудные места для русскоговорящих: ${lang.focus}. Скажи план одной фразой и начни с первого пункта.`,
    // i18n-ignore: prompt / tool result for the AI model
    "- Иди по плану: пункт получился (разбор хороший) → language_lesson item done и следующий пункт. После трёх неудачных попыток на фразе — не дожимай: коротко подбодри, language_lesson item later и переходи дальше; к отложенному вернись в конце.",
    // i18n-ignore: prompt / tool result for the AI model
    "- Пункты кончились или пользователь хочет закончить → language_lesson finish (improved — что стало лучше, drill — что тренировать) и скажи итог одной-двумя фразами.",
    // i18n-ignore: prompt / tool result for the AI model
    "- Темп: один ход — одна инструкция. Никаких лекций.",
  ].join("\n")
}
export const ENGLISH_LESSON_RULES = lessonRules(lessonLanguage("en")!)

export function lessonStateBlock(state: LessonState, current: { target: string | null; previous: string | null }): string {
  const s = state.session
  // i18n-ignore: prompt / tool result for the AI model
  const lines = [`## Состояние урока`, `Уровень: ${state.level ? `${state.level.label}${state.level.note ? ` (${state.level.note})` : ""}` : "не определён — начни с быстрой проверки"}`]
  if (s?.plan.length) {
    // i18n-ignore: prompt / tool result for the AI model
    lines.push("План:", ...s.plan.map((item, i) => `${i}. [${item.status}] ${item.sound}: ${item.words.join(", ")} — «${item.phrase}»`))
  // i18n-ignore: prompt / tool result for the AI model
  } else lines.push("План: нет")
  if (current.target) {
    const stats = phraseStats(state, current.target)
    // i18n-ignore: prompt / tool result for the AI model
    lines.push(`Текущая фраза для повтора: «${current.target}»${stats ? ` — попыток ${stats.tries}, неудачных ${stats.fails}` : ""}`)
    // i18n-ignore: prompt / tool result for the AI model
    if (stats && stats.fails >= MAX_FAILED_TRIES) lines.push(`На этой фразе уже ${stats.fails} неудачные попытки: отложи её (item later) и переходи к следующему пункту.`)
  }
  const last = state.history.at(-1)
  // i18n-ignore: prompt / tool result for the AI model
  if (last) lines.push(`Прошлый урок: лучше — ${last.improved}; тренировать — ${last.drill}`)
  return lines.join("\n")
}
