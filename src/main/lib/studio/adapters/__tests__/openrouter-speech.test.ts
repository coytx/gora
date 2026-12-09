import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import type { MediaRunner } from "../../../media-process/ffmpeg"
import { StudioFailure } from "../../errors"
import { convertSpeech, speechConvertArgs } from "../../speech-transcode"
import { createOpenRouterAdapter, mapOpenRouterAudioModel, mergeSpeechLists, siblingIds } from "../openrouter"
import { chooseWire, parseSpeechRefusal, pcmFormatOf, planSpeech, wireOfBytes } from "../openrouter-speech"
import { KEY, mockFetch } from "./fetch-mock"
import { inputs, NEVER_ABORTED, req } from "./request-fixtures"

/** Entries as `GET /audio/speech/models` returns them (read from the live listing on 2026-11-28; voice lists shortened). */
const entry = (id: string, supported: Record<string, unknown>, pricing = { prompt: "0.00002", completion: "0" }) => ({
  id, name: id, pricing, input_modalities: [{ type: "text" }], output_modalities: [{ type: "speech", supported_parameters: supported }],
})
const LIST = [
  entry("bytedance-seed/seed-tts-3-0", { voice: { type: "enum", values: ["multi_male_mpho_v3_uranus_bigtts", "multi_female_skye_v3_uranus_bigtts"] }, response_format: { type: "enum", values: ["mp3", "pcm", "wav"] }, speed: { type: "range", min: 0.5, max: 2 }, instructions: { type: "unknown" } }),
  entry("qwen/qwen3-tts-1.7b", { voice: { type: "enum", values: ["vivian", "serena", "uncle_fu"], references: "excluded" }, response_format: { type: "enum", values: ["mp3", "pcm"] } }),
  entry("assemblyai/assemblyai-tts-1", { voice: { type: "enum", values: ["aai-antonioluis", "aai-audrey"] }, response_format: { type: "enum", values: ["mp3", "pcm"] } }),
  entry("heygen/heygen-voice-1-turbo", { voice: { type: "enum", values: ["nadine", "tabitha", "bram"], references: "excluded" }, response_format: { type: "enum", values: ["pcm"] } }),
  entry("google/gemini-2.5-flash-tts", { voice: { type: "enum", values: ["Zephyr", "Puck", "Charon"] }, response_format: { type: "enum", values: ["pcm", "wav"] }, instructions: { type: "unknown" } }),
  entry("elevenlabs/eleven-v3", { voice: { type: "enum", values: ["george", "sarah"] }, response_format: { type: "enum", values: ["mp3", "pcm"] }, speed: { type: "range", min: 0.7, max: 1.2 } }),
  entry("fish-audio/s2-pro", { voice: { type: "unknown" }, response_format: { type: "enum", values: ["mp3", "pcm"] }, speed: { type: "range", min: 0.5, max: 2 }, instructions: { type: "unknown" } }),
  entry("microsoft/mai-voice-2", { voice: { type: "enum", values: ["en-US-Harper:MAI-Voice-2", "ru-RU-Dariya:MAI-Voice-2"] }, response_format: { type: "enum", values: ["mp3", "pcm"] }, speed: { type: "range", min: 0.5, max: 2 } }),
]
const model = (id: string) => mapOpenRouterAudioModel(LIST.find((item) => item.id === id), "audio")!
const speak = (patch = {}) => req({ kind: "audio", audioKind: "speech", prompt: "Привет", count: 1, ...patch })

describe("OpenRouter speech capabilities", () => {
  it("reads voices (default first), native formats, speed range and instructions from the speech-models listing", () => {
    expect(model("bytedance-seed/seed-tts-3-0")).toMatchObject({ voiceDefault: "multi_male_mpho_v3_uranus_bigtts", nativeFormats: ["mp3", "pcm", "wav"], speed: { min: 0.5, max: 2 }, instructions: true, formats: ["mp3", "wav"] })
    expect(model("qwen/qwen3-tts-1.7b")).toMatchObject({ voiceDefault: "vivian", nativeFormats: ["mp3", "pcm"], speed: null, instructions: false })
    expect(model("assemblyai/assemblyai-tts-1")).toMatchObject({ speed: null, instructions: false })
    expect(model("heygen/heygen-voice-1-turbo")).toMatchObject({ nativeFormats: ["pcm"], speed: null, voiceDefault: "nadine", textMax: 10_000 })
    expect(model("fish-audio/s2-pro")).toMatchObject({ voices: [], voiceDefault: null, instructions: true })
    expect(model("microsoft/mai-voice-2").voices.map((voice) => [voice.id, voice.language])).toEqual([["en-US-Harper:MAI-Voice-2", "en"], ["ru-RU-Dariya:MAI-Voice-2", "ru"]])
  })

  it("falls back to the data table when the model carries no parameter block", () => {
    const kokoro = mapOpenRouterAudioModel({ id: "hexgrad/kokoro-82m", supported_voices: ["af_bella", "af_heart"] }, "audio")!
    expect(kokoro).toMatchObject({ voiceDefault: "af_heart", nativeFormats: ["mp3", "pcm"], speed: { min: 0.25, max: 4 }, instructions: false })
    expect(kokoro.voices.map((voice) => voice.id)).toEqual(["af_heart", "af_bella"])
    const gemini = mapOpenRouterAudioModel({ id: "google/gemini-2.5-flash-tts" }, "audio")!
    expect(gemini).toMatchObject({ nativeFormats: ["pcm", "wav"], instructions: true, speed: null })
    expect(mapOpenRouterAudioModel({ id: "someone/new-tts" }, "audio")).toMatchObject({ voices: [], nativeFormats: ["mp3", "pcm"], speed: null, instructions: false })
  })
})

describe("OpenRouter speech request bodies", () => {
  const body = (id: string, patch = {}) => planSpeech(model(id), speak(patch)).body

  it("seed-tts: always a voice, mp3 as asked, speed only when it is not 1", () => {
    expect(body("bytedance-seed/seed-tts-3-0")).toEqual({ model: "bytedance-seed/seed-tts-3-0", input: "Привет", response_format: "mp3", voice: "multi_male_mpho_v3_uranus_bigtts" })
    expect(body("bytedance-seed/seed-tts-3-0", { speed: 1, voice: "multi_female_skye_v3_uranus_bigtts", format: "wav" })).toEqual({ model: "bytedance-seed/seed-tts-3-0", input: "Привет", response_format: "wav", voice: "multi_female_skye_v3_uranus_bigtts" })
    expect(body("bytedance-seed/seed-tts-3-0", { speed: 1.25, instructions: " calm " })).toMatchObject({ speed: 1.25, instructions: "calm" })
  })

  it("qwen3-tts: default voice, mp3 natively, wav is asked as mp3 (converted later), no speed", () => {
    expect(body("qwen/qwen3-tts-1.7b")).toEqual({ model: "qwen/qwen3-tts-1.7b", input: "Привет", response_format: "mp3", voice: "vivian" })
    expect(planSpeech(model("qwen/qwen3-tts-1.7b"), speak({ format: "wav", speed: 1.5 }))).toMatchObject({ wire: "mp3", target: "wav", body: { response_format: "mp3", voice: "vivian" } })
    expect(body("qwen/qwen3-tts-1.7b", { speed: 1.5 })).not.toHaveProperty("speed")
  })

  it("assemblyai-tts: no speed, whatever the form held", () => {
    expect(body("assemblyai/assemblyai-tts-1", { speed: 1.2 })).toEqual({ model: "assemblyai/assemblyai-tts-1", input: "Привет", response_format: "mp3", voice: "aai-antonioluis" })
  })

  it("heygen: the only native format is pcm, whatever is wanted; no speed, no instructions", () => {
    expect(planSpeech(model("heygen/heygen-voice-1-turbo"), speak({ speed: 1.3, instructions: "x" }))).toEqual({ wire: "pcm", target: "mp3", body: { model: "heygen/heygen-voice-1-turbo", input: "Привет", response_format: "pcm", voice: "nadine" } })
    expect(planSpeech(model("heygen/heygen-voice-1-turbo"), speak({ format: "wav" })).wire).toBe("pcm")
  })

  it("gemini: wav is native, mp3 is asked as wav (self-describing), instructions go along", () => {
    expect(planSpeech(model("google/gemini-2.5-flash-tts"), speak({ instructions: "slowly" }))).toMatchObject({ wire: "wav", target: "mp3", body: { response_format: "wav", voice: "Zephyr", instructions: "slowly" } })
    expect(planSpeech(model("google/gemini-2.5-flash-tts"), speak({ format: "wav" }))).toMatchObject({ wire: "wav", target: "wav" })
  })

  it("a model with no voice list sends no voice unless one is named", () => {
    expect(body("fish-audio/s2-pro")).not.toHaveProperty("voice")
    expect(body("fish-audio/s2-pro", { voice: "ref-123" })).toMatchObject({ voice: "ref-123" })
  })

  it("prefers a self-describing wire over pcm when the target is missing", () => {
    expect(chooseWire(["mp3", "pcm"], "wav")).toBe("mp3")
    expect(chooseWire(["pcm", "wav"], "mp3")).toBe("wav")
    expect(chooseWire(["pcm"], "wav")).toBe("pcm")
    expect(chooseWire([], "mp3")).toBe("mp3")
  })
})

describe("OpenRouter speech refusals", () => {
  it("reads the provider's own messages", () => {
    expect(parseSpeechRefusal("An explicit voice is required for this TTS provider.")).toEqual({ voice: true })
    expect(parseSpeechRefusal('response_format "wav" is not supported by this provider. Supported: mp3, pcm.')).toEqual({ rejectedFormat: "wav", formats: ["mp3", "pcm"] })
    expect(parseSpeechRefusal('response_format "mp3" is not supported by this provider. Supported: pcm.')).toEqual({ rejectedFormat: "mp3", formats: ["pcm"] })
    expect(parseSpeechRefusal("speed is not supported by AssemblyAI TTS; omit it or send 1.")).toEqual({ speed: true })
    expect(parseSpeechRefusal("Provider returned error")).toBeNull()
    expect(parseSpeechRefusal("The model is overloaded")).toBeNull()
  })
})

describe("OpenRouter speech: self-healing", () => {
  const MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(40, 1)])
  const ok = () => new Response(new Uint8Array(MP3), { headers: { "content-type": "audio/mpeg" } })
  const refuse = (message: string) => ({ status: 400, json: { error: { code: 400, message } } })
  const memory = () => { const store = new Map<string, string>(); return { store, kv: { get: (key: string) => store.get(key) ?? null, set: (key: string, value: string | null) => { if (value === null) store.delete(key); else store.set(key, value) } } } }
  const code = async (p: Promise<unknown>) => ((await p.then(() => null, (e) => e)) as StudioFailure).code

  it("retries once without speed when the provider says speed is unsupported, and remembers it", async () => {
    // The catalog (a stale cache, say) promised a speed range this model does not have.
    const stale = { ...model("assemblyai/assemblyai-tts-1"), speed: { min: 0.5, max: 2 } }
    const { store, kv } = memory()
    const { fetch, calls } = mockFetch((call) => ("speed" in (call.body as object) ? refuse("speed is not supported by AssemblyAI TTS; omit it or send 1.") : ok()))
    const adapter = createOpenRouterAdapter({ fetch, kv })
    const result = await adapter.submit(KEY, stale, speak({ speed: 1.5 }), inputs(), NEVER_ABORTED)
    expect(result).toMatchObject({ state: "done", files: [{ kind: "bytes" }] })
    expect(calls.map((call) => call.body)).toEqual([
      { model: "assemblyai/assemblyai-tts-1", input: "Привет", response_format: "mp3", voice: "aai-antonioluis", speed: 1.5 },
      { model: "assemblyai/assemblyai-tts-1", input: "Привет", response_format: "mp3", voice: "aai-antonioluis" },
    ])
    expect(JSON.parse(store.get("studio.openrouter.speech.assemblyai/assemblyai-tts-1")!)).toEqual({ speed: false })
    // The next request is right the first time.
    await adapter.submit(KEY, stale, speak({ speed: 1.5 }), inputs(), NEVER_ABORTED)
    expect(calls).toHaveLength(3)
    expect(calls[2]!.body).not.toHaveProperty("speed")
  })

  it("retries once with a format the provider supports, converts to the owner's, and remembers it", async () => {
    // A model whose metadata said mp3 was fine (HeyGen makes pcm only).
    const wrong = { ...model("heygen/heygen-voice-1-turbo"), nativeFormats: ["mp3", "pcm"] }
    const { store, kv } = memory()
    const PCM = Buffer.alloc(4800, 3)
    const { fetch, calls } = mockFetch((call) => ((call.body as { response_format: string }).response_format === "mp3"
      ? refuse('response_format "mp3" is not supported by this provider. Supported: pcm.')
      : new Response(new Uint8Array(PCM), { headers: { "content-type": "audio/pcm" } })))
    const runs: string[][] = []
    const mediaRunner: MediaRunner = async (_binary, args) => { runs.push(args); writeFileSync(args.at(-1)!, Buffer.from("ID3-converted")); return { stdout: "", stderr: "" } }
    const result = await createOpenRouterAdapter({ fetch, kv, mediaRunner }).submit(KEY, wrong, speak(), inputs(), NEVER_ABORTED)
    expect(calls.map((call) => (call.body as { response_format: string }).response_format)).toEqual(["mp3", "pcm"])
    expect(JSON.parse(store.get("studio.openrouter.speech.heygen/heygen-voice-1-turbo")!)).toEqual({ formats: ["pcm"] })
    expect(runs).toHaveLength(1)
    expect(runs[0]).toEqual(expect.arrayContaining(["-f", "s16le", "-ar", "44100", "-ac", "1", "-c:a", "libmp3lame"]))
    expect(result.state === "done" && result.files[0]).toEqual({ kind: "bytes", bytes: Buffer.from("ID3-converted") })
  })

  it("does not retry a voice that is required when none is known: the failure says so, with the provider's text", async () => {
    const { fetch, calls } = mockFetch(() => refuse("An explicit voice is required for this TTS provider."))
    const bare = model("fish-audio/s2-pro")
    const failure = await createOpenRouterAdapter({ fetch }).submit(KEY, bare, speak(), inputs(), NEVER_ABORTED).catch((e) => e as StudioFailure)
    expect(failure).toBeInstanceOf(StudioFailure)
    expect((failure as StudioFailure).code).toBe("voice-required")
    expect((failure as StudioFailure).message).toBe("An explicit voice is required for this TTS provider.")
    expect(calls).toHaveLength(1)
  })

  it("retries only once: a second refusal is reported with its specific code", async () => {
    const stale = { ...model("qwen/qwen3-tts-1.7b"), nativeFormats: ["wav"], speed: { min: 0.5, max: 2 } }
    const { fetch, calls } = mockFetch((call) => ("speed" in (call.body as object) ? refuse("speed is not supported by AssemblyAI TTS; omit it or send 1.")
      : refuse('response_format "wav" is not supported by this provider. Supported: mp3, pcm.')))
    const failure = await createOpenRouterAdapter({ fetch }).submit(KEY, stale, speak({ speed: 1.5, format: "wav" }), inputs(), NEVER_ABORTED).catch((e) => e as StudioFailure)
    expect(calls).toHaveLength(2)
    expect((failure as StudioFailure).code).toBe("format-unsupported")
  })

  it("leaves other 400s and other failures alone", async () => {
    const { fetch, calls } = mockFetch(() => refuse("Provider returned error"))
    expect(await code(createOpenRouterAdapter({ fetch }).submit(KEY, model("qwen/qwen3-tts-1.7b"), speak(), inputs(), NEVER_ABORTED))).toBe("bad-request")
    expect(calls).toHaveLength(1)
    const limited = mockFetch(() => ({ status: 429, json: { error: { message: "speed is not supported" } } }))
    expect(await code(createOpenRouterAdapter({ fetch: limited.fetch }).submit(KEY, model("qwen/qwen3-tts-1.7b"), speak(), inputs(), NEVER_ABORTED))).toBe("rate-limited")
    expect(limited.calls).toHaveLength(1)
  })

  it("applies what was learned to the catalog the picker shows", async () => {
    const { kv } = memory()
    kv.set("studio.openrouter.speech.elevenlabs/eleven-v3", JSON.stringify({ speed: false, formats: ["pcm"] }))
    const { fetch, calls } = mockFetch(() => ({ json: { data: LIST } }))
    const models = await createOpenRouterAdapter({ fetch, kv }).listModels(KEY, "audio")
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/audio/speech/models")
    expect(models).toHaveLength(LIST.length)
    expect(models.find((item) => item.id === "elevenlabs/eleven-v3")).toMatchObject({ speed: null, nativeFormats: ["pcm"] })
    expect(models.find((item) => item.id === "elevenlabs/eleven-flash-v2")).toBeUndefined()
  })

  it("lists through the plain /models filter when the speech-models listing is not there", async () => {
    const { fetch, calls } = mockFetch((call) => (call.url.includes("/audio/speech/models") ? { status: 404, json: { error: { message: "not found" } } } : { json: { data: [{ id: "hexgrad/kokoro-82m", supported_voices: ["af_heart"] }] } }))
    const models = await createOpenRouterAdapter({ fetch }).listModels(KEY, "audio")
    expect(calls.map((call) => call.url)).toEqual(["https://openrouter.ai/api/v1/audio/speech/models", "https://openrouter.ai/api/v1/models?output_modalities=speech"])
    expect(models[0]).toMatchObject({ id: "hexgrad/kokoro-82m", voiceDefault: "af_heart" })
  })
})

/** The `:free` variants as `GET /models?output_modalities=speech` lists them (read live 2026-12-09): no parameter block, zero prices. */
const plainFree = (id: string, voices: string[] | null) => ({ id, name: id, pricing: { prompt: "0", completion: "0" }, supported_parameters: [], supported_voices: voices, architecture: { output_modalities: ["speech"] } })
const FREE_PLAIN = [
  plainFree("fish-audio/s3-pro:free", null),
  plainFree("fish-audio/s2.1-pro-free:free", null),
  plainFree("heygen/heygen-voice-1-turbo:free", ["nadine", "tabitha", "bram", "gareth"]),
  plainFree("fish-audio/s2-pro", null),
]
const FREE_RICH = [
  entry("fish-audio/s2.1-pro", { voice: { type: "unknown" }, response_format: { type: "enum", values: ["mp3", "pcm"] }, speed: { type: "range", min: 0.5, max: 2 }, instructions: { type: "unknown" } }),
  entry("fish-audio/s2-pro", { voice: { type: "unknown" }, response_format: { type: "enum", values: ["mp3", "pcm"] } }),
  entry("heygen/heygen-voice-1-turbo", { voice: { type: "enum", values: ["nadine", "tabitha", "bram", "gareth"] }, response_format: { type: "enum", values: ["pcm"] } }),
]

describe("OpenRouter speech: the :free variants", () => {
  it("names the model a variant copies", () => {
    expect(siblingIds("fish-audio/s2.1-pro-free:free")).toEqual(["fish-audio/s2.1-pro-free", "fish-audio/s2.1-pro"])
    expect(siblingIds("heygen/heygen-voice-1-turbo:free")).toEqual(["heygen/heygen-voice-1-turbo"])
    expect(siblingIds("fish-audio/s1")).toEqual([])
  })

  it("merges the plain listing into the rich one: only the missing ids are added, with the sibling's parameters", () => {
    const merged = mergeSpeechLists(FREE_RICH, FREE_PLAIN)
    expect(merged.map((raw) => raw.id)).toEqual(["fish-audio/s2.1-pro", "fish-audio/s2-pro", "heygen/heygen-voice-1-turbo", "fish-audio/s3-pro:free", "fish-audio/s2.1-pro-free:free", "heygen/heygen-voice-1-turbo:free"])
    expect(merged[1]).toBe(FREE_RICH[1])
    const heygen = mapOpenRouterAudioModel(merged[5], "audio")!
    expect(heygen).toMatchObject({ id: "heygen/heygen-voice-1-turbo:free", nativeFormats: ["pcm"], voiceDefault: "nadine", price: { unit: "free", usd: 0 } })
    expect(heygen.voices.map((voice) => voice.id)).toContain("gareth")
    expect(mapOpenRouterAudioModel(merged[4], "audio")).toMatchObject({ nativeFormats: ["mp3", "pcm"], instructions: true, speed: { min: 0.5, max: 2 }, price: { unit: "free", usd: 0 } })
    // No sibling at all (s3-pro): the table of defaults for the vendor decides, and the model is still there.
    expect(mapOpenRouterAudioModel(merged[3], "audio")).toMatchObject({ id: "fish-audio/s3-pro:free", voices: [], nativeFormats: ["mp3", "pcm"], price: { unit: "free", usd: 0 } })
  })

  it("lists them from the adapter, with both listings read", async () => {
    const { fetch, calls } = mockFetch((call) => ({ json: { data: call.url.includes("/audio/speech/models") ? FREE_RICH : FREE_PLAIN } }))
    const models = await createOpenRouterAdapter({ fetch }).listModels(KEY, "audio")
    expect(calls.map((call) => call.url)).toEqual(["https://openrouter.ai/api/v1/audio/speech/models", "https://openrouter.ai/api/v1/models?output_modalities=speech"])
    expect(models.map((item) => item.id)).toEqual(expect.arrayContaining(["fish-audio/s3-pro:free", "fish-audio/s2.1-pro-free:free", "heygen/heygen-voice-1-turbo:free"]))
    expect(models.filter((item) => item.id === "fish-audio/s2-pro")).toHaveLength(1)
  })

  it("still lists the rich catalog when the plain listing fails", async () => {
    const { fetch } = mockFetch((call) => (call.url.includes("/audio/speech/models") ? { json: { data: FREE_RICH } } : { status: 500, json: { error: { message: "down" } } }))
    expect((await createOpenRouterAdapter({ fetch }).listModels(KEY, "audio")).map((item) => item.id)).toEqual(FREE_RICH.map((raw) => raw.id))
  })

  it("speaks with a free model: its own id and the voice asked for in the body, mp3 bytes kept as mp3", async () => {
    const merged = mergeSpeechLists(FREE_RICH, FREE_PLAIN)
    const fish = mapOpenRouterAudioModel(merged[4], "audio")!
    expect(planSpeech(fish, speak()).body).toEqual({ model: "fish-audio/s2.1-pro-free:free", input: "Привет", response_format: "mp3" })
    const heygen = mapOpenRouterAudioModel(merged[5], "audio")!
    expect(planSpeech(heygen, speak({ voice: "gareth" })).body).toEqual({ model: "heygen/heygen-voice-1-turbo:free", input: "Привет", response_format: "pcm", voice: "gareth" })
  })
})

describe("OpenRouter speech: converting the audio", () => {
  let dir = ""
  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

  it("builds the ffmpeg arguments: raw pcm gets its rate and channels, a container needs none", () => {
    expect(speechConvertArgs("/in.pcm", "/out.wav", { from: "pcm", to: "wav", rate: 44_100, channels: 1 })).toEqual([
      "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe",
      "-f", "s16le", "-ar", "44100", "-ac", "1", "-i", "/in.pcm", "-vn", "-c:a", "pcm_s16le", "-fs", String(200 * 1024 * 1024), "/out.wav",
    ])
    const fromWav = speechConvertArgs("/in.wav", "/out.mp3", { from: "wav", to: "mp3", rate: 24_000, channels: 1 })
    expect(fromWav).not.toContain("-f")
    expect(fromWav).toEqual(expect.arrayContaining(["-i", "/in.wav", "-c:a", "libmp3lame", "-b:a", "128k"]))
  })

  it("reads the rate from the content type, else the model's documented rate, else 24 kHz", () => {
    expect(pcmFormatOf("heygen/heygen-voice-1", null)).toEqual({ rate: 44_100, channels: 1 })
    expect(pcmFormatOf("google/gemini-2.5-flash-tts", "audio/pcm")).toEqual({ rate: 24_000, channels: 1 })
    expect(pcmFormatOf("any/model", "audio/pcm;rate=16000;channels=2")).toEqual({ rate: 16_000, channels: 2 })
  })

  it("tells what the bytes are: a RIFF header and ID3 are believed, raw samples that look like a frame sync are not", () => {
    expect(wireOfBytes(Buffer.from("RIFF\0\0\0\0WAVEfmt "), null, "mp3")).toBe("wav")
    expect(wireOfBytes(Buffer.from("ID3\u0004rest"), "audio/pcm", "pcm")).toBe("mp3")
    expect(wireOfBytes(Buffer.from([0xff, 0xff, 0x01, 0x00]), "audio/pcm", "pcm")).toBe("pcm")
    expect(wireOfBytes(Buffer.from([0xff, 0xfb, 0x90, 0x00]), null, "mp3")).toBe("mp3")
    expect(wireOfBytes(Buffer.from([1, 2, 3, 4]), "audio/pcm", "pcm")).toBe("pcm")
  })

  it("converts through the runner and removes its working files; a failure keeps the text without paths", async () => {
    const seen: string[] = []
    const runner: MediaRunner = async (binary, args) => { seen.push(binary, args.at(-1)!); writeFileSync(args.at(-1)!, Buffer.from("OUT")); return { stdout: "", stderr: "" } }
    const out = await convertSpeech(Buffer.alloc(100), { from: "pcm", to: "wav", rate: 24_000, channels: 1 }, { runner })
    expect(out.toString()).toBe("OUT")
    expect(seen[0]).toBe("ffmpeg")
    const failing: MediaRunner = async () => { throw new Error("Unknown encoder at /tmp/gora-speech-x/in.pcm") }
    const failure = await convertSpeech(Buffer.alloc(100), { from: "pcm", to: "mp3", rate: 24_000, channels: 1 }, { runner: failing }).catch((e) => e as StudioFailure)
    expect((failure as StudioFailure).code).toBe("speech-convert-failed")
    expect((failure as StudioFailure).message).not.toContain("/tmp/")
  })

  const hasFfmpeg = (() => { try { return require("node:child_process").spawnSync("ffmpeg", ["-version"]).status === 0 } catch { return false } })()
  it.skipIf(!hasFfmpeg)("really converts 24 kHz pcm to a wav with a header and to an mp3 with real ffmpeg", async () => {
    dir = mkdtempSync(join(tmpdir(), "speech-real-"))
    writeFileSync(join(dir, "marker"), "")
    const pcm = Buffer.alloc(48_000)
    for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 8000), i * 2)
    const wav = await convertSpeech(pcm, { from: "pcm", to: "wav", rate: 24_000, channels: 1 })
    expect(wav.toString("latin1", 0, 4)).toBe("RIFF")
    expect(wav.readUInt32LE(24)).toBe(24_000)
    const mp3 = await convertSpeech(wav, { from: "wav", to: "mp3", rate: 24_000, channels: 1 })
    expect(wireOfBytes(mp3, null, "wav")).toBe("mp3")
    expect(readFileSync(join(dir, "marker")).length).toBe(0)
  })
})
