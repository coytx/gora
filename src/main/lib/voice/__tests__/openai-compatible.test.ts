/**
 * The OpenAI-shaped speech requests — OpenAI, Groq and the self-hosted speaches server — pinned at the
 * public engine entry points (`transcribeWith` / `synthesizeWith`), so the one adapter behind them can
 * be refactored without the wire shape drifting: URLs, auth, models, form/JSON fields, the local
 * quirks (VAD, hallucination guard, Piper model per voice, no opus) and the error mapping.
 */
import Database from "better-sqlite3"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../db/migrate"
import { afterEach, describe, expect, it } from "vitest"
import { synthesizeWith, transcribeWith, VoiceEngineError } from "../engines"
import { asrOrder, ttsOrder, voiceStatus } from "../service"
import { defaultVoiceSettings, readVoiceSettings, updateVoiceSettings, voiceSettingsPatchSchema, type VoiceSettings } from "../settings"

type Call = { url: string; init: RequestInit }
function fakeFetch(handler: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} }
    calls.push(call)
    return handler(call, calls.length - 1)
  }) as typeof fetch
  return { impl, calls }
}
const headersOf = (call: Call) => (call.init.headers ?? {}) as Record<string, string>
const formOf = (call: Call) => call.init.body as FormData
const jsonOf = (call: Call) => JSON.parse(String(call.init.body)) as Record<string, unknown>
const asr = (text = "Привет", language = "russian") => Response.json({ text, language })
const audio = Buffer.from("OggS fake audio")
const request = { audio, mimeType: "audio/ogg", vocabulary: ["Мама", "Антон Петров"] }
const localSettings = (patch: Partial<VoiceSettings> = {}): VoiceSettings => ({ ...defaultVoiceSettings(), localUrl: "http://speech:8000/", ...patch })

async function collect(chunks: AsyncIterable<Uint8Array>) {
  let n = 0
  for await (const chunk of chunks) n += chunk.length
  return n
}

describe("OpenAI-compatible ASR", () => {
  it("openai: api.openai.com, bearer key, gpt-4o-transcribe, the vocabulary prompt, no VAD", async () => {
    const { impl, calls } = fakeFetch(() => asr())
    const result = await transcribeWith("openai", { openai: "sk-x" }, defaultVoiceSettings(), { ...request, language: "ru-RU" }, impl)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/audio/transcriptions")
    expect(headersOf(calls[0]!)).toEqual({ Authorization: "Bearer sk-x" })
    const form = formOf(calls[0]!)
    expect(form.get("model")).toBe("gpt-4o-transcribe")
    expect(form.get("language")).toBe("ru")
    expect(String(form.get("prompt"))).toContain("Мама, Антон Петров")
    expect(form.get("response_format")).toBe("json")
    expect(form.get("temperature")).toBe("0")
    expect(form.has("vad_filter")).toBe(false)
    expect((form.get("file") as File).name).toBe("audio.ogg")
    expect(result).toEqual({ text: "Привет", language: "ru", engine: "openai", model: "gpt-4o-transcribe" })
  })

  it("groq: api.groq.com, whisper-large-v3 and a shorter prompt (224-token cap)", async () => {
    const vocabulary = Array.from({ length: 200 }, (_, i) => `Имя${i}`)
    const { impl, calls } = fakeFetch(() => asr())
    const result = await transcribeWith("groq", { groq: "gsk-y" }, defaultVoiceSettings(), { ...request, vocabulary }, impl)
    expect(calls[0]!.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions")
    expect(headersOf(calls[0]!)).toEqual({ Authorization: "Bearer gsk-y" })
    expect(formOf(calls[0]!).get("model")).toBe("whisper-large-v3")
    expect(String(formOf(calls[0]!).get("prompt")).length).toBeLessThanOrEqual(420)
    expect(result.model).toBe("whisper-large-v3")
    const openai = fakeFetch(() => asr())
    await transcribeWith("openai", { openai: "k" }, defaultVoiceSettings(), { ...request, vocabulary }, openai.impl)
    expect(String(formOf(openai.calls[0]!).get("prompt")).length).toBeGreaterThan(420)
  })

  it("local: the configured server, no auth header, deployment model (or the turbo default), VAD on", async () => {
    const { impl, calls } = fakeFetch(() => asr("Позвони маме"))
    const result = await transcribeWith("local", {}, localSettings(), request, impl)
    expect(calls[0]!.url).toBe("http://speech:8000/v1/audio/transcriptions")
    expect(headersOf(calls[0]!)).toEqual({})
    const form = formOf(calls[0]!)
    expect(form.get("model")).toBe("deepdml/faster-whisper-large-v3-turbo-ct2")
    expect(form.get("vad_filter")).toBe("true")
    expect(String(form.get("prompt")).length).toBeLessThanOrEqual(420)
    expect(result).toMatchObject({ text: "Позвони маме", language: "ru", engine: "local", model: "deepdml/faster-whisper-large-v3-turbo-ct2" })
    await transcribeWith("local", {}, localSettings({ localAsrModel: "my/whisper" }), request, impl)
    expect(formOf(calls[1]!).get("model")).toBe("my/whisper")
  })

  it("local without an address is a clear engine error; a missing key is not checked up front", async () => {
    const { impl, calls } = fakeFetch(() => asr())
    await expect(transcribeWith("local", {}, defaultVoiceSettings(), request, impl)).rejects.toMatchObject({
      name: "VoiceEngineError", engine: "local", status: 0, message: "local: адрес сервера речи не задан",
    })
    expect(calls).toHaveLength(0)
  })

  it("language: «auto» sends none, «mixed» sends none and asks for both scripts, «en» an English prompt", async () => {
    const { impl, calls } = fakeFetch(() => asr("hello", "english"))
    const auto = await transcribeWith("openai", { openai: "k" }, defaultVoiceSettings(), { ...request, language: "auto" }, impl)
    expect(formOf(calls[0]!).has("language")).toBe(false)
    expect(formOf(calls[0]!).has("prompt")).toBe(false)
    expect(auto.language).toBe("en")
    await transcribeWith("openai", { openai: "k" }, defaultVoiceSettings(), { ...request, language: "mixed" }, impl)
    expect(formOf(calls[1]!).has("language")).toBe(false)
    expect(String(formOf(calls[1]!).get("prompt"))).toContain("English")
    await transcribeWith("openai", { openai: "k" }, defaultVoiceSettings(), { ...request, language: "en-US" }, impl)
    expect(formOf(calls[2]!).get("language")).toBe("en")
    expect(String(formOf(calls[2]!).get("prompt"))).toMatch(/^An English conversation/)
  })

  it("local only: a hallucinated repeat is re-decoded once without the prompt, and the better text wins", async () => {
    const hallucinated = "Д" + "а".repeat(30)
    const { impl, calls } = fakeFetch((_call, i) => asr(i === 0 ? hallucinated : "Да, конечно"))
    const result = await transcribeWith("local", {}, localSettings(), request, impl)
    expect(calls).toHaveLength(2)
    expect(formOf(calls[0]!).has("prompt")).toBe(true)
    expect(formOf(calls[1]!).has("prompt")).toBe(false)
    expect(result.text).toBe("Да, конечно")
    // The retry failing keeps the first answer.
    const failing = fakeFetch((_call, i) => (i === 0 ? asr(hallucinated) : new Response("down", { status: 500 })))
    expect((await transcribeWith("local", {}, localSettings(), request, failing.impl)).text).toBe(hallucinated)
    // Cloud engines are not retried.
    const cloud = fakeFetch(() => asr(hallucinated))
    await transcribeWith("openai", { openai: "k" }, defaultVoiceSettings(), request, cloud.impl)
    expect(cloud.calls).toHaveLength(1)
  })

  it("maps HTTP failures: 401/403 key rejected, 429 rate limit, otherwise the body", async () => {
    const run = (status: number, body = "") => transcribeWith("groq", { groq: "g" }, defaultVoiceSettings(), request, fakeFetch(() => new Response(body, { status })).impl)
    await expect(run(401)).rejects.toMatchObject({ engine: "groq", status: 401, message: "groq: 401 ключ не принят" })
    await expect(run(403)).rejects.toMatchObject({ message: "groq: 403 ключ не принят" })
    await expect(run(429)).rejects.toMatchObject({ message: "groq: 429 лимит запросов" })
    await expect(run(500, "model  is\nloading")).rejects.toMatchObject({ status: 500, message: "groq: 500 model is loading" })
    await expect(run(500)).rejects.toBeInstanceOf(VoiceEngineError)
  })
})

describe("OpenAI-compatible TTS", () => {
  const bytes = () => new Response(new Uint8Array([1, 2, 3, 4]))

  it("openai: gpt-4o-mini-tts, bearer key, the chosen voice and speed, spoken-Russian instructions by default", async () => {
    const { impl, calls } = fakeFetch(bytes)
    const stream = await synthesizeWith("openai", { openai: "sk-x" }, defaultVoiceSettings(), { text: "Привет", format: "mp3", voice: "nova", speed: 1.2 }, impl)
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/audio/speech")
    expect(headersOf(calls[0]!)).toEqual({ "Content-Type": "application/json", Authorization: "Bearer sk-x" })
    expect(jsonOf(calls[0]!)).toMatchObject({ model: "gpt-4o-mini-tts", voice: "nova", input: "Привет", speed: 1.2, response_format: "mp3" })
    expect(String(jsonOf(calls[0]!).instructions)).toContain("по-русски")
    expect(stream).toMatchObject({ engine: "openai", model: "gpt-4o-mini-tts", voice: "nova", contentType: "audio/mpeg" })
    expect(stream.sampleRate).toBeUndefined()
    expect(await collect(stream.chunks)).toBe(4)
    await synthesizeWith("openai", { openai: "sk-x" }, defaultVoiceSettings(), { text: "Привет", format: "mp3", speed: 1, instructions: "Шёпотом" }, impl)
    expect(jsonOf(calls[1]!)).toMatchObject({ voice: "coral", instructions: "Шёпотом" })
  })

  it("openai: opus is supported (audio/ogg); pcm is raw 24 kHz, sample-aligned", async () => {
    const odd = fakeFetch(() => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1001)); c.enqueue(new Uint8Array(3800)); c.close() } })))
    const opus = await synthesizeWith("openai", { openai: "k" }, defaultVoiceSettings(), { text: "Привет", format: "opus", speed: 1 }, odd.impl)
    expect(opus.contentType).toBe("audio/ogg")
    expect(jsonOf(odd.calls[0]!).response_format).toBe("opus")
    await collect(opus.chunks)
    const pcm = await synthesizeWith("openai", { openai: "k" }, defaultVoiceSettings(), { text: "Привет", format: "pcm", speed: 1 }, odd.impl)
    expect(pcm.contentType).toBe("audio/L16;rate=24000;channels=1")
    expect(pcm.sampleRate).toBe(24_000)
    const sizes: number[] = []
    for await (const chunk of pcm.chunks) sizes.push(chunk.length)
    expect(sizes.every((n) => n % 2 === 0)).toBe(true)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(4800)
  })

  it("local: the server's /v1/audio/speech with no auth and no instructions; the Piper model follows a catalog voice", async () => {
    const { impl, calls } = fakeFetch(bytes)
    const picked = await synthesizeWith("local", {}, localSettings({ localTtsModel: "custom/model" }), { text: "Проверка", format: "mp3", voice: "ru_RU-denis-medium", speed: 1 }, impl)
    expect(calls[0]!.url).toBe("http://speech:8000/v1/audio/speech")
    expect(headersOf(calls[0]!)).toEqual({ "Content-Type": "application/json" })
    const body = jsonOf(calls[0]!)
    expect(body).toMatchObject({ model: "speaches-ai/piper-ru_RU-denis-medium", voice: "ru_RU-denis-medium", response_format: "mp3" })
    expect("instructions" in body).toBe(false)
    expect(picked).toMatchObject({ engine: "local", model: "speaches-ai/piper-ru_RU-denis-medium", voice: "ru_RU-denis-medium", contentType: "audio/mpeg" })
    await collect(picked.chunks)
    // A bare alias (GORA_VOICE_TTS_VOICE=irina) is not a Piper id: the deployment's TTS model decides.
    await synthesizeWith("local", {}, localSettings({ localTtsModel: "speaches-ai/piper-ru_RU-irina-medium" }), { text: "Привет", format: "mp3", voice: "irina", speed: 1 }, impl)
    expect(jsonOf(calls[1]!)).toMatchObject({ model: "speaches-ai/piper-ru_RU-irina-medium", voice: "irina" })
    // No voice: the engine default is itself a catalog (Piper) voice, so it picks its own model.
    await synthesizeWith("local", {}, localSettings({ localTtsModel: "custom/model" }), { text: "Привет", format: "mp3", speed: 1 }, impl)
    expect(jsonOf(calls[2]!)).toMatchObject({ model: "speaches-ai/piper-ru_RU-irina-medium", voice: "ru_RU-irina-medium" })
    // An unknown, non-Piper voice id falls to the deployment's model, or irina's when none is set.
    await synthesizeWith("local", {}, localSettings({ localTtsModel: "custom/model" }), { text: "Привет", format: "mp3", voice: "alloy", speed: 1 }, impl)
    expect(jsonOf(calls[3]!)).toMatchObject({ model: "custom/model", voice: "alloy" })
    await synthesizeWith("local", {}, localSettings(), { text: "Привет", format: "mp3", voice: "alloy", speed: 1 }, impl)
    expect(jsonOf(calls[4]!).model).toBe("speaches-ai/piper-ru_RU-irina-medium")
  })

  it("local: opus is a 400 before any request; an unset address is a clear error", async () => {
    const { impl, calls } = fakeFetch(bytes)
    await expect(synthesizeWith("local", {}, localSettings(), { text: "Привет", format: "opus", speed: 1 }, impl)).rejects.toMatchObject({
      name: "VoiceEngineError", engine: "local", status: 400, message: "формат opus не поддерживается локальным движком речи; используйте mp3 или pcm",
    })
    await expect(synthesizeWith("local", {}, defaultVoiceSettings(), { text: "Привет", format: "mp3", speed: 1 }, impl)).rejects.toMatchObject({
      engine: "local", status: 0, message: "local: адрес сервера речи не задан",
    })
    expect(calls).toHaveLength(0)
  })

  it("maps HTTP failures like ASR, and only the expressive engine sees <say> tags", async () => {
    const down = fakeFetch(() => new Response("", { status: 429 }))
    await expect(synthesizeWith("openai", { openai: "k" }, defaultVoiceSettings(), { text: "Привет", format: "mp3", speed: 1 }, down.impl)).rejects.toMatchObject({ engine: "openai", status: 429, message: "openai: 429 лимит запросов" })
    const ok = fakeFetch(bytes)
    await synthesizeWith("local", {}, localSettings(), { text: "<say emotion=\"happy\">Привет</say>", format: "mp3", speed: 1 }, ok.impl)
    expect(jsonOf(ok.calls[0]!).input).toBe("Привет")
  })
})

describe("which providers count as configured", () => {
  const flags = (list: Array<{ engine: string; configured: boolean }>) => Object.fromEntries(list.map((e) => [e.engine, e.configured]))

  it("OpenAI and Groq need their key; the self-hosted server needs its address; Groq has no TTS", () => {
    const none = voiceStatus(defaultVoiceSettings(), {})
    expect(none.asr.map((e) => e.engine)).toEqual(["openai", "elevenlabs", "deepgram", "groq", "local"])
    expect(none.tts.map((e) => e.engine)).toEqual(["elevenlabs", "yandex", "openai", "local", "emotive"])
    expect(Object.values(flags(none.asr)).concat(Object.values(flags(none.tts)))).not.toContain(true)
    expect([none.activeAsr, none.activeTts]).toEqual([null, null])

    const keyed = voiceStatus(defaultVoiceSettings(), { groq: "g", elevenlabs: "e" })
    expect(flags(keyed.asr)).toMatchObject({ openai: false, elevenlabs: true, deepgram: false, groq: true, local: false })
    expect(flags(keyed.tts)).toMatchObject({ elevenlabs: true, yandex: false, openai: false, local: false })
    expect([keyed.activeAsr, keyed.activeTts]).toEqual(["elevenlabs", "elevenlabs"])

    const hosted = voiceStatus(localSettings(), {})
    expect(flags(hosted.asr)).toMatchObject({ openai: false, groq: false, local: true })
    expect(flags(hosted.tts)).toMatchObject({ openai: false, local: true })
    expect([hosted.activeAsr, hosted.activeTts]).toEqual(["local", "local"])
  })

  it("an explicit choice leads, the other configured providers follow in the fixed preference order", () => {
    const settings = localSettings({ asrEngine: "groq", ttsEngine: "local" })
    expect(asrOrder(settings, { openai: "k", groq: "g", deepgram: "d" })).toEqual(["groq", "openai", "deepgram", "local"])
    expect(ttsOrder(settings, { openai: "k", yandex: "y" })).toEqual(["local", "yandex", "openai"])
    // A chosen engine that is not configured is skipped, not an error.
    expect(asrOrder({ ...settings, localUrl: null }, { openai: "k" })).toEqual(["openai"])
    expect(ttsOrder({ ...defaultVoiceSettings(), ttsEngine: "openai" }, {})).toEqual([])
  })
})

describe("saved voice settings keep working", () => {
  it("a stored row with provider engines, a self-hosted server and models reads back unchanged", () => {
    const sqlite = new Database(":memory:")
    migrateDatabase(sqlite, REPO_MIGRATIONS_DIR)
    updateVoiceSettings(sqlite, { asrEngine: "groq", ttsEngine: "local", voice: "ru_RU-dmitri-medium", localUrl: "http://speech:8000", localAsrModel: "my/whisper", localTtsModel: "my/piper" })
    expect(readVoiceSettings(sqlite)).toMatchObject({ asrEngine: "groq", ttsEngine: "local", voice: "ru_RU-dmitri-medium", localUrl: "http://speech:8000", localAsrModel: "my/whisper", localTtsModel: "my/piper" })
    // A row written by an older build (extra keys, missing keys) still resolves, field by field.
    sqlite.prepare("UPDATE voice_settings SET settings = ? WHERE id = 'default'").run(JSON.stringify({ asrEngine: "openai", ttsEngine: "openai", legacyFlag: true }))
    expect(readVoiceSettings(sqlite)).toMatchObject({ asrEngine: "openai", ttsEngine: "openai", speed: 1, localUrl: null })
    for (const engine of ["openai", "groq", "local"] as const) expect(voiceSettingsPatchSchema.safeParse({ asrEngine: engine }).success).toBe(true)
    for (const engine of ["openai", "local"] as const) expect(voiceSettingsPatchSchema.safeParse({ ttsEngine: engine }).success).toBe(true)
  })

  describe("Russian recogniser (GORA_VOICE_RU_ASR_URL)", () => {
    const settings = { ...defaultVoiceSettings(), localUrl: "http://speech:8000" }
    const withUrl = async <T,>(run: () => Promise<T>) => {
      process.env.GORA_VOICE_RU_ASR_URL = "http://giga:8000"
      try { return await run() } finally { delete process.env.GORA_VOICE_RU_ASR_URL }
    }
    const json = (text: string) => new Response(JSON.stringify({ text }), { status: 200 })

    it("Russian speech goes there and whisper is not asked", async () => {
      const urls: string[] = []
      const result = await withUrl(() => transcribeWith("local", {}, settings, { ...request, language: "ru" }, (async (url: string) => { urls.push(String(url)); return json("Как дела?") }) as never))
      expect(urls).toEqual(["http://giga:8000/v1/audio/transcriptions"])
      expect(result).toMatchObject({ text: "Как дела?", language: "ru", engine: "local", model: "gigaam-v3" })
    })

    it("whisper takes over when it is down or heard nothing, and always takes other languages", async () => {
      for (const [language, first] of [["ru", () => { throw new Error("ECONNREFUSED") }], ["ru", () => json("")], ["en", null]] as const) {
        const urls: string[] = []
        const result = await withUrl(() => transcribeWith("local", {}, settings, { ...request, language }, (async (url: string) => {
          urls.push(String(url))
          return String(url).startsWith("http://giga") ? first!() : json("ok")
        }) as never))
        expect(urls.at(-1)).toBe("http://speech:8000/v1/audio/transcriptions")
        expect(urls.length).toBe(first ? 2 : 1)
        expect(result.text).toBe("ok")
      }
    })
  })

  describe("TinyASR (GORA_VOICE_TINYASR_URL)", () => {
    const settings = { ...defaultVoiceSettings(), localUrl: "http://speech:8000" }
    afterEach(() => { delete process.env.GORA_VOICE_TINYASR_URL; delete process.env.GORA_VOICE_RU_ASR_URL })
    const ask = async (language: string, answer: (url: string) => Response, vocabulary = ["Дашенька"]) => {
      process.env.GORA_VOICE_TINYASR_URL = "http://tiny:8000/"
      process.env.GORA_VOICE_RU_ASR_URL = "http://giga:8000"
      const calls: Array<{ url: string; form: FormData }> = []
      const result = await transcribeWith("local", {}, settings, { ...request, language, vocabulary }, (async (url: string, init: RequestInit) => {
        calls.push({ url: String(url), form: init.body as FormData })
        return answer(String(url))
      }) as never)
      return { result, calls, hosts: calls.map((c) => new URL(c.url).hostname) }
    }
    const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status })

    it("takes every language first, with the owner's words", async () => {
      const { result, calls, hosts } = await ask("en-US", () => json({ text: "Fix it.", language: "en" }))
      expect(hosts).toEqual(["tiny"])
      expect(calls[0]!.url).toBe("http://tiny:8000/v1/audio/transcriptions")
      expect(calls[0]!.form.get("language")).toBe("en")
      expect(String(calls[0]!.form.get("hotwords")).split("\n")).toEqual(expect.arrayContaining(["Дашенька", "pull request"]))
      expect(result).toMatchObject({ text: "Fix it.", language: "en", engine: "local", model: "tinyasr" })
    })

    it("chooses the language itself, leaning to the owner's and English; mixed speech is Russian", async () => {
      const auto = await ask("auto", () => json({ text: "Guten Tag", language: "de" }))
      expect(auto.calls[0]!.form.has("language")).toBe(false)
      expect(String(auto.calls[0]!.form.get("prefer"))).toMatch(/^[a-z]{2},en$/)
      expect(auto.result.language).toBe("de")
      expect((await ask("mixed", () => json({ text: "Открой pull request", language: "ru" }))).calls[0]!.form.get("language")).toBe("ru")
    })

    it("nothing heard, no such language or a dead sidecar: the next recogniser takes the recording", async () => {
      const giga = (first: () => Response) => (url: string) => (url.includes("tiny") ? first() : json({ text: "Да." }))
      expect((await ask("ru", giga(() => json({ text: "", language: "ru" })))).hosts).toEqual(["tiny", "giga"])
      expect((await ask("ru", giga(() => { throw new Error("ECONNREFUSED") }))).result).toMatchObject({ text: "Да.", model: "gigaam-v3" })
      expect((await ask("eo", giga(() => json({ error: {} }, 404)))).hosts).toEqual(["tiny", "speech"])
    })
  })
})
