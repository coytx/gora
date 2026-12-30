/**
 * Voice TRPC router
 * Speech for desktop and Settings → Голос: transcription and synthesis go
 * through the profile's voice service (`../../voice`); the phone uses the
 * streaming `/voice/*` HTTP paths of the server instead.
 */

import { execSync } from "node:child_process"
import { safeHomedir, safeUsername } from "../../platform/safe-user"
import { z } from "zod"
import { getSqlite } from "../../db"
import { isDemoMode } from "../../demo"
import { getProviderCredentialService, VOICE_KEY_PROVIDERS } from "../../provider-credentials"
import { DEFAULT_VOICES, transcribeWith, VOICE_CATALOG } from "../../voice/engines"
import { pronunciationPollBody } from "../../voice/pronunciation-body"
import { getVoiceService, resolveVoiceKeys, voiceStatus, VoiceUnavailableError } from "../../voice/service"
import { tinyAsrUrl } from "../../voice/tinyasr"
import { defaultVoiceSettings, updateVoiceSettings, voiceSettingsPatchSchema, type TtsEngine } from "../../voice/settings"
import { listClones } from "../../voice/clones"
import { addVocabularyTerm, listUserVocabulary, listVocabulary, removeVocabularyTerm, replaceVocabularyTerms } from "../../voice/vocabulary"
import { publicProcedure, router } from "../index"
import { tm } from "../../i18n"

// Max audio size: 25MB (Whisper API limit)
const MAX_AUDIO_SIZE = 25 * 1024 * 1024

// Cache for OpenAI API key
let cachedOpenAIKey: string | null | undefined = undefined

// User-configured OpenAI API key (from settings, set via IPC)
let userConfiguredOpenAIKey: string | null = null

/**
 * Set OpenAI API key from user settings
 * Called from renderer via tRPC
 */
export function setUserOpenAIKey(key: string | null): void {
  userConfiguredOpenAIKey = key?.trim() || null
  // Clear env cache so next call re-evaluates
  cachedOpenAIKey = undefined
}

/**
 * Get OpenAI API key from multiple sources (priority order):
 * 1. User-configured key from settings
 * 2. Vite env vars (.env.local files)
 * 3. process.env
 * 4. Shell environment
 */
function getOpenAIApiKey(): string | null {
  // Demo mode: never the owner's key (process.env or `$SHELL -ilc`).
  if (isDemoMode()) return null
  // First check user-configured key (highest priority, not cached)
  if (userConfiguredOpenAIKey && userConfiguredOpenAIKey.startsWith("sk-")) {
    return userConfiguredOpenAIKey
  }

  // Return cached value if already fetched from env
  if (cachedOpenAIKey !== undefined) {
    return cachedOpenAIKey
  }

  // Check Vite env vars (works with .env.local files)
  const viteKey = (import.meta.env as Record<string, string | undefined>)
    .MAIN_VITE_OPENAI_API_KEY
  if (viteKey) {
    cachedOpenAIKey = viteKey
    console.log(
      "[Voice] Using OPENAI_API_KEY from Vite env (MAIN_VITE_OPENAI_API_KEY)"
    )
    return cachedOpenAIKey
  }

  // Check process.env (works in dev mode)
  if (process.env.OPENAI_API_KEY) {
    cachedOpenAIKey = process.env.OPENAI_API_KEY
    console.log("[Voice] Using OPENAI_API_KEY from process.env")
    return cachedOpenAIKey
  }

  // Try to get from the login shell's environment (a production build launched from the dock or Start menu has
  // none of the shell's exports). Windows has no login shell to ask: process.env above is all there is there.
  const shellKey = process.platform === "win32" ? null : readOpenAIKeyFromLoginShell()
  if (shellKey) {
    cachedOpenAIKey = shellKey
    console.log("[Voice] Using OPENAI_API_KEY from shell environment")
    return cachedOpenAIKey
  }

  cachedOpenAIKey = null
  return null
}

/** `$SHELL -ilc 'echo $OPENAI_API_KEY'` on macOS and Linux (zsh when SHELL is unset on the Mac, sh elsewhere). */
function readOpenAIKeyFromLoginShell(): string | null {
  try {
    const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh")
    const result = execSync(`${shell} -ilc 'echo $OPENAI_API_KEY'`, {
      encoding: "utf8",
      timeout: 5000,
      env: {
        HOME: safeHomedir(),
        USER: safeUsername(),
        SHELL: shell,
      } as unknown as NodeJS.ProcessEnv,
    })
    const key = result.trim()
    return key && key !== "$OPENAI_API_KEY" && key.startsWith("sk-") ? key : null
  } catch (err) {
    console.error("[Voice] Failed to read OPENAI_API_KEY from shell:", err)
    return null
  }
}

/**
 * Clear cached API key (for testing)
 */
export function clearOpenAIKeyCache(): void {
  cachedOpenAIKey = undefined
}

const keyInput = z.object({
  provider: z.enum([...VOICE_KEY_PROVIDERS, "yandexFolderId"]),
  /** Empty clears the key. */
  value: z.string().max(400),
})

/**
 * User clones as voice items for the «Живой голос» group, flagged `custom: true`. Carries both
 * `label` (desktop catalog shape) and `name`/`gender`/`locale` (the `voices` procedure shape).
 */
function customVoiceItems(): Array<{ id: string; label: string; name: string; gender: "male" | "female"; locale: string; custom: true }> {
  return listClones(getSqlite()).map((c) => ({ id: c.id, label: c.name, name: c.name, gender: c.gender, locale: "ru-RU", custom: true as const }))
}

/** The voice catalog with the owner's clones appended to the emotive group. */
function catalogWithClones() {
  return { ...VOICE_CATALOG, emotive: [...VOICE_CATALOG.emotive, ...customVoiceItems()] }
}

async function voiceSettingsView() {
  const service = getVoiceService()
  const settings = service.settings()
  const keys = await resolveVoiceKeys()
  return {
    settings,
    dictionary: listUserVocabulary(getSqlite()).map((item) => item.term),
    ...voiceStatus(settings, keys),
    keys: { openai: !!keys.openai, groq: !!keys.groq, deepgram: !!keys.deepgram, elevenlabs: !!keys.elevenlabs, yandex: !!keys.yandex, yandexFolderId: !!keys.yandexFolderId },
    voices: catalogWithClones(),
    defaultVoices: DEFAULT_VOICES,
  }
}

export const voiceRouter = router({
  /**
   * Transcribe audio to text with the profile's speech engine (Settings →
   * Голос), biased with the owner's vocabulary. Falls back to a legacy
   * renderer-supplied OpenAI key when no engine is configured.
   */
  transcribe: publicProcedure
    .input(
      z.object({
        audio: z.string(), // base64 encoded audio
        format: z.enum(["webm", "wav", "mp3", "m4a", "ogg"]).default("webm"),
        language: z.string().optional(), // ISO 639-1 code (e.g., "en", "ru")
        hints: z.array(z.string().max(80)).max(100).optional(),
      })
    )
    .mutation(async ({ input }) => {
      const audioBuffer = Buffer.from(input.audio, "base64")
      if (audioBuffer.length > MAX_AUDIO_SIZE) {
        throw new Error(
          `Audio too large (${Math.round(audioBuffer.length / 1024 / 1024)}MB). Maximum is 25MB.`
        )
      }
      const mimeType = input.format === "m4a" ? "audio/mp4" : input.format === "mp3" ? "audio/mpeg" : `audio/${input.format}`
      try {
        const result = await getVoiceService().transcribe({ audio: audioBuffer, mimeType, language: input.language, hints: input.hints })
        return { text: result.text, language: result.language, engine: result.engine, latencyMs: result.latencyMs }
      } catch (error) {
        if (!(error instanceof VoiceUnavailableError) || !getOpenAIApiKey()) throw error
      }
      // No speech engine is configured, but an OpenAI key exists (Models tab, shell environment): the same
      // OpenAI provider the voice service would use with it.
      const started = Date.now()
      const result = await transcribeWith("openai", { openai: getOpenAIApiKey()! }, defaultVoiceSettings(), { audio: audioBuffer, mimeType, language: input.language, vocabulary: [] })
      return { text: result.text, language: result.language, engine: result.engine, latencyMs: Date.now() - started }
    }),

  /** Check if voice transcription is available */
  /** An async lesson transcribe's score (long-poll: waits up to `waitMs` for it). */
  pronunciationResult: publicProcedure
    .input(z.object({ id: z.string().max(64), waitMs: z.number().int().min(0).max(20_000).optional() }))
    .query(async ({ input }) => {
      const result = await getVoiceService().pronunciationResult(input.id, input.waitMs ?? 0)
      return result ? pronunciationPollBody(input.id, result) : null
    }),

  isAvailable: publicProcedure.query(async () => {
    const status = await getVoiceService().status().catch(() => null)
    const hasLegacyKey = !!getOpenAIApiKey()
    const available = !!status?.activeAsr || hasLegacyKey
    return {
      available,
      method: available ? ("local" as const) : null,
      engine: status?.activeAsr ?? (hasLegacyKey ? "openai" : null),
      reason: available ? undefined : tm("srvConnection.voice.setupAsr"),
      /** The phone sends live audio to /voice/transcribe/stream only when this is true. */
      streamingAsr: status?.activeAsr === "local" && tinyAsrUrl() !== null,
    }
  }),

  /** Settings → Голос: settings, engine availability, key presence (never values), voices. */
  settings: publicProcedure.query(() => voiceSettingsView()),

  updateSettings: publicProcedure
    .input(voiceSettingsPatchSchema)
    .mutation(({ input }) => {
      const service = getVoiceService()
      updateVoiceSettings(getSqlite(), input)
      service.clearCache()
      return voiceSettingsView()
    }),

  setKey: publicProcedure
    .input(keyInput)
    .mutation(async ({ input }) => {
      await getProviderCredentialService().setVoiceKey(input.provider, input.value)
      getVoiceService().clearCache()
      return voiceSettingsView()
    }),

  /** Voices of the active (or given) TTS engine; `defaultId` is what synthesis uses without `voice`. */
  voices: publicProcedure
    .input(z.object({ engine: z.enum(["elevenlabs", "yandex", "openai", "local", "emotive"]).optional() }).optional())
    .query(async ({ input }) => {
      const service = getVoiceService()
      const settings = service.settings()
      const status = voiceStatus(settings, await resolveVoiceKeys())
      const engine: TtsEngine | null = input?.engine ?? (settings.ttsEngine === "auto" ? status.activeTts : settings.ttsEngine)
      if (!engine) return { engine: null, voices: [], defaultId: null }
      // Omit `gender` entirely when a label has no «жен»/«муж» (e.g. English practice voices):
      // emitting `gender: undefined` makes SuperJSON write an "undefined" meta entry that older
      // phone decoders reject (SUPERJSON_TYPE_UNSUPPORTED) → the picker breaks for the whole list.
      const voices: Array<Record<string, unknown>> = VOICE_CATALOG[engine].map((voice) => {
        // i18n-ignore: voice catalog labels are Russian data
        const gender = /жен/.test(voice.label) ? ("female" as const) : /муж/.test(voice.label) ? ("male" as const) : undefined
        return {
          id: voice.id,
          name: voice.label.replace(/\s*\((?:[^)]*)\)\s*$/, ""),
          ...(gender ? { gender } : {}),
          locale: engine === "openai" ? "multi" : voice.id.startsWith("en_GB") ? "en-GB" : voice.id.startsWith("en_") ? "en-US" : "ru-RU",
        }
      })
      // The owner's clones belong to the «Живой голос» group.
      if (engine === "emotive") voices.push(...customVoiceItems())
      return { engine, voices, defaultId: settings.voice ?? DEFAULT_VOICES[engine] }
    }),

  /** «Свой голос»: user voice clones on the expressive engine. Upload/check go through the raw
   * HTTP paths /voice/clones[/check]; these manage the saved clones. */
  clones: router({
    list: publicProcedure.query(() =>
      getVoiceService().listClones().map((c) => ({ id: c.id, name: c.name, voice: c.id, createdAt: c.createdAt, durationSec: c.durationSec })),
    ),
    rename: publicProcedure
      .input(z.object({ id: z.string().min(1).max(80), name: z.string().trim().min(1).max(60) }))
      .mutation(({ input }) => ({ clone: getVoiceService().renameClone(input.id, input.name.trim()) })),
    delete: publicProcedure
      .input(z.object({ id: z.string().min(1).max(80) }))
      .mutation(({ input }) => getVoiceService().deleteClone(input.id)),
  }),

  /** The «Словарь» (user terms + aliases) and the automatic terms (dossier, projects, boards, habits). */
  vocabulary: router({
    list: publicProcedure.query(() => listVocabulary(getSqlite())),
    /** «Исправить»: add {term:"Кубернетес", aliases:["кубер нетис"]}; aliases merge into an existing term. */
    add: publicProcedure
      .input(z.object({ term: z.string().min(2).max(80), aliases: z.array(z.string().min(1).max(80)).max(20).optional() }))
      .mutation(({ input }) => addVocabularyTerm(getSqlite(), input)),
    remove: publicProcedure
      .input(z.object({ id: z.string().min(1).max(100) }))
      .mutation(({ input }) => ({ removed: removeVocabularyTerm(getSqlite(), input.id) })),
    /** Settings textarea: the full list of user terms. */
    replace: publicProcedure
      .input(z.object({ terms: z.array(z.string().max(80)).max(500) }))
      .mutation(({ input }) => replaceVocabularyTerms(getSqlite(), input.terms)),
  }),

  /** «Проверить голос»: a short phrase with the current settings (or one engine), base64 audio. */
  preview: publicProcedure
    .input(z.object({
      text: z.string().min(1).max(400).optional(),
      engine: z.enum(["elevenlabs", "yandex", "openai", "local"]).optional(),
      voice: z.string().max(120).optional(),
      speed: z.number().min(0.5).max(2).optional(),
    }))
    .mutation(async ({ input }) => {
      const started = Date.now()
      const output = await getVoiceService().synthesize({
        text: input.text ?? tm("srvConnection.voice.sample"),
        engine: input.engine, voice: input.voice, speed: input.speed, format: "mp3",
      })
      const parts: Buffer[] = []
      let firstChunkMs: number | null = null
      for await (const chunk of output.chunks) {
        if (firstChunkMs === null) firstChunkMs = Date.now() - started
        parts.push(Buffer.from(chunk))
      }
      return {
        audio: Buffer.concat(parts).toString("base64"), contentType: output.contentType,
        engine: output.engine, voice: output.voice, model: output.model, cached: output.cached,
        firstChunkMs, totalMs: Date.now() - started,
      }
    }),

  /**
   * Set OpenAI API key from user settings
   * This allows users without a paid subscription to use their own API key
   */
  setOpenAIKey: publicProcedure
    .input(z.object({ key: z.string() }))
    .mutation(({ input }) => {
      const key = input.key.trim()

      // Validate key format if provided
      if (key && !key.startsWith("sk-")) {
        throw new Error("Invalid OpenAI API key format. Key should start with 'sk-'")
      }

      setUserOpenAIKey(key || null)

      return { success: true }
    }),

  /**
   * Check if user has configured an OpenAI API key
   */
  hasOpenAIKey: publicProcedure.query(() => {
    return { hasKey: !!getOpenAIApiKey() }
  }),
})
