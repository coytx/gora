import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let active: string | null = null
// No speech engine configured: the voice service reports it, so the router may fall back to a bare OpenAI key.
vi.mock("../../../voice/service", async (orig) => {
  const actual = await orig<typeof import("../../../voice/service")>()
  return { ...actual, getVoiceService: () => ({ status: async () => ({ activeAsr: active }), transcribe: async () => { throw new actual.VoiceUnavailableError("Распознавание речи не настроено") } }) }
})
// A shell lookup of OPENAI_API_KEY must never run here.
vi.mock("node:child_process", async (orig) => ({ ...(await orig<object>()), execSync: () => "" }))

const ctx = { getWindow: () => null, identity: { kind: "internal", source: "test" } } as never
const { voiceRouter, setUserOpenAIKey, clearOpenAIKeyCache } = await import("../voice")

const audio = Buffer.from("fake webm audio").toString("base64")
let env: string | undefined

beforeEach(() => {
  env = process.env.OPENAI_API_KEY
  delete process.env.OPENAI_API_KEY
  setUserOpenAIKey(null)
  clearOpenAIKeyCache()
})
afterEach(() => {
  vi.unstubAllGlobals()
  if (env === undefined) delete process.env.OPENAI_API_KEY
  else process.env.OPENAI_API_KEY = env
  setUserOpenAIKey(null)
  clearOpenAIKeyCache()
})

describe("voice.transcribe without a configured engine", () => {
  it("falls back to the owner's OpenAI key through the OpenAI-compatible adapter", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return Response.json({ text: " Привет  мир ", language: "russian" })
    })
    setUserOpenAIKey("sk-owner-key")
    const result = await voiceRouter.createCaller(ctx).transcribe({ audio, format: "webm", language: "ru" })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/audio/transcriptions")
    expect(calls[0]!.init.headers).toEqual({ Authorization: "Bearer sk-owner-key" })
    const form = calls[0]!.init.body as FormData
    expect(form.get("model")).toBe("gpt-4o-transcribe")
    expect(form.get("language")).toBe("ru")
    expect((form.get("file") as File).name).toBe("audio.webm")
    expect(result).toMatchObject({ text: "Привет мир", language: "ru", engine: "openai" })
  })

  it("without any OpenAI key the service's error reaches the caller and nothing is sent", async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal("fetch", fetchSpy)
    await expect(voiceRouter.createCaller(ctx).transcribe({ audio, format: "webm" })).rejects.toThrow("Распознавание речи не настроено")
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe("voice.isAvailable", () => {
  afterEach(() => { active = null; delete process.env.GORA_VOICE_TINYASR_URL })
  it("offers live dictation only when TinyASR is deployed and the server's own recognition is in use", async () => {
    const streaming = async () => (await voiceRouter.createCaller(ctx).isAvailable()).streamingAsr
    active = "local"
    expect(await streaming()).toBe(false)
    process.env.GORA_VOICE_TINYASR_URL = "http://tiny:8000"
    expect(await streaming()).toBe(true)
    active = "groq"
    expect(await streaming()).toBe(false)
  })
})
