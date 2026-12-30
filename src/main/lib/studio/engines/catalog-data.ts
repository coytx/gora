/**
 * Студия engines: the catalogue of what the Gora server can run locally, as DATA (no code path depends on a model name).
 * Figures come from a measured engines spike; a figure that
 * was not measured says `measured: false`. Licences are from the model cards; `commercialOk: false` is the conservative
 * reading of an unclear licence.
 */
import type { StudioEngineFile, StudioEngineModelSpec, StudioEngineSpec, StudioHfRole, StudioSdcppRun } from "../../../../shared/studio-engines"
import type { StudioVoice } from "../../../../shared/studio"

const MiB = 1024 ** 2
const GiB = 1024 ** 3

/** speaches, the same image the gora-speech sidecar runs (pinned by digest, CPU build). */
export const SPEACHES_IMAGE = {
  ref: "ghcr.io/speaches-ai/speaches",
  digest: "sha256:21e3df06d842fb7802ab470dd77c25f0e8c0d22950e8d8c6ae886e851af53ef8",
} as const

/** sd.cpp has no official CPU image: Gora builds this tag from the pinned release zip (deploy/studio-engines/sdcpp/Dockerfile). */
export const SDCPP_RELEASE = {
  tag: "master-1147-3b0426f",
  zipName: "sd-master-3b0426f-bin-Linux-Ubuntu-26.04-x86_64.zip",
  zipUrl: "https://github.com/leejet/stable-diffusion.cpp/releases/download/master-1147-3b0426f/sd-master-3b0426f-bin-Linux-Ubuntu-26.04-x86_64.zip",
  zipSha256: "2033b96b8e227d95c6f7e4cfdef4a1160670ac5fbe467f3539cff57681037c05",
  zipBytes: 30_973_863,
  baseImage: "ubuntu:26.04@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db",
} as const
export const SDCPP_IMAGE_REF = `gora-studio-sdcpp:${SDCPP_RELEASE.tag}`

export const ENGINE_VOICE_SERVER = "voice-server"
export const ENGINE_TINYASR = "tinyasr"
export const ENGINE_SPEACHES = "speaches"
export const ENGINE_SDCPP = "sdcpp"

const voice = (id: string, label: string, language: string, gender: "f" | "m"): StudioVoice => ({ id, label, language, gender })

/** Transcript: seconds of work per second of audio at 4 threads (turbo 5.4-5.8x, small 8x at 8 threads, base 17-23x at 8 threads). */
const transcript = (id: string, label: string, bytes: number, ram: number, rtf: number, tier: StudioEngineModelSpec["tier"], extra: Partial<StudioEngineModelSpec> = {}): StudioEngineModelSpec => ({
  id, kind: "transcript", audioKind: null, label, descriptionKey: `studio.engines.model.${id.split("/").pop()!.replace(/\./g, "_")}`,
  languages: [], voices: [], source: { type: "speaches", id }, diskBytes: bytes, ramBytes: ram,
  license: "MIT", commercialOk: true, tier, speed: { realTimeFactor: rtf, secondsPerItem: null, measured: true }, ...extra,
})

const speech = (id: string, label: string, languages: string[], voices: StudioVoice[], license: string, commercialOk: boolean | null, tier: StudioEngineModelSpec["tier"], rtf: number, measured: boolean, bytes: number): StudioEngineModelSpec => ({
  id, kind: "audio", audioKind: "speech", label, descriptionKey: `studio.engines.model.${id.split("/").pop()!.replace(/\./g, "_")}`,
  languages, voices, source: { type: "speaches", id }, diskBytes: bytes, ramBytes: 600 * MiB,
  license, commercialOk, tier, speed: { realTimeFactor: rtf, secondsPerItem: null, measured },
})

const KOKORO_VOICES: StudioVoice[] = [
  voice("af_heart", "Heart", "en", "f"), voice("af_bella", "Bella", "en", "f"), voice("af_nicole", "Nicole", "en", "f"),
  voice("am_adam", "Adam", "en", "m"), voice("am_michael", "Michael", "en", "m"),
  voice("bf_emma", "Emma", "en", "f"), voice("bm_george", "George", "en", "m"),
]

export const SPEACHES_MODELS: StudioEngineModelSpec[] = [
  transcript("deepdml/faster-whisper-large-v3-turbo-ct2", "Whisper large-v3 turbo", 1_650 * MiB, 2.5 * GiB, 0.18, "default"),
  transcript("Systran/faster-whisper-small", "Whisper small", 470 * MiB, 1 * GiB, 0.125, "light"),
  transcript("Systran/faster-whisper-base", "Whisper base", 145 * MiB, 0.5 * GiB, 0.05, "light"),
  // Russian voices. denis and dmitri are CC0 (safe for any use); irina's dataset licence is unknown; ruslan is non-commercial.
  speech("speaches-ai/piper-ru_RU-denis-medium", "Denis (ru)", ["ru"], [voice("denis", "Denis", "ru", "m")], "CC0", true, "default", 0.26, false, 62 * MiB),
  speech("speaches-ai/piper-ru_RU-dmitri-medium", "Dmitri (ru)", ["ru"], [voice("dmitri", "Dmitri", "ru", "m")], "CC0", true, "light", 0.26, false, 62 * MiB),
  speech("speaches-ai/piper-ru_RU-irina-medium", "Irina (ru)", ["ru"], [voice("irina", "Irina", "ru", "f")], "Unknown (RHVoice dataset)", false, "experimental", 0.26, true, 61 * MiB),
  speech("speaches-ai/piper-ru_RU-ruslan-medium", "Ruslan (ru)", ["ru"], [voice("ruslan", "Ruslan", "ru", "m")], "CC BY-NC-SA 4.0", false, "experimental", 0.26, false, 62 * MiB),
  speech("speaches-ai/piper-en_US-lessac-medium", "Lessac (en)", ["en"], [voice("lessac", "Lessac", "en", "f")], "Blizzard 2013 (restricted)", false, "experimental", 0.2, true, 61 * MiB),
  speech("speaches-ai/piper-en_US-ryan-medium", "Ryan (en)", ["en"], [voice("ryan", "Ryan", "en", "m")], "CC BY-NC-SA 4.0", false, "experimental", 0.2, false, 62 * MiB),
  // Kokoro runs at about real time on this CPU (0.9-1.3x): an English-and-others option, not a light default, and it has no Russian.
  speech("speaches-ai/Kokoro-82M-v1.0-ONNX", "Kokoro 82M (en)", ["en"], KOKORO_VOICES, "Apache-2.0", true, "experimental", 1.0, true, 338 * MiB),
]

export type SdcppModelRun = StudioSdcppRun

const FLUX_ID = "flux2-klein-4b-q4_0"
const SD15_ID = "sd15-q8_0"

export const SDCPP_RUNS: Record<string, SdcppModelRun> = {
  [FLUX_ID]: {
    layout: { "flux-2-klein-4b-Q4_0.gguf": "diffusion_models", "Qwen3-4B-Q4_K_M.gguf": "text_encoders", "flux2-vae.safetensors": "vae" },
    flags: ["--diffusion-model", { path: "diffusion_models/flux-2-klein-4b-Q4_0.gguf" }, "--vae", { path: "vae/flux2-vae.safetensors" }, "--llm", { path: "text_encoders/Qwen3-4B-Q4_K_M.gguf" }, "--cfg-scale", "1.0", "--sampling-method", "euler"],
    sample: { steps: 4, method: "euler", cfg: 1 },
    maxSide: 1024,
    sides: [512, 768, 1024],
  },
  [SD15_ID]: {
    layout: { "stable-diffusion-v1-5-pruned-emaonly-Q8_0.gguf": "checkpoints" },
    flags: ["-m", { path: "checkpoints/stable-diffusion-v1-5-pruned-emaonly-Q8_0.gguf" }],
    sample: { steps: 20, method: "euler_a", cfg: 7 },
    maxSide: 768,
    sides: [512, 768],
  },
}

const sdFile = (repo: string, revision: string, path: string, bytes: number, sha256: string): StudioEngineFile => ({ repo, revision, path, bytes, sha256 })

const FLUX2_KLEIN_Q4_0 = sdFile("leejet/FLUX.2-klein-4B-GGUF", "3b1f5a9dc3ab", "flux-2-klein-4b-Q4_0.gguf", 2_460_378_560, "d1023499ef3f2f82ff7c50e6778495195c1b6cc34835741778868428111f9ff4")
const QWEN3_4B_Q4_K_M = sdFile("unsloth/Qwen3-4B-GGUF", "22c9fc8a8c77", "Qwen3-4B-Q4_K_M.gguf", 2_497_281_312, "f6f851777709861056efcdad3af01da38b31223a3ba26e61a4f8bf3a2195813a")
const FLUX2_VAE = sdFile("Comfy-Org/flux2-klein-4B", "5b3abca5c0dc", "split_files/vae/flux2-vae.safetensors", 336_211_292, "868fe7b343cc8f3a19dbcfcafbc3d5f888802be3f89bd81b65b3621a066ce8f3")

/**
 * Known-good companion files per sd.cpp architecture (the ids of `SD_ARCHES` in hf/rules.ts): what a user-added FLUX.2 klein
 * checkpoint is prefilled with. Only architectures whose companions were verified on the server are listed (spike 2026-11-28).
 */
export const SDCPP_COMPANIONS: Record<string, Partial<Record<StudioHfRole, StudioEngineFile[]>>> = {
  "flux2-klein": { llm: [QWEN3_4B_Q4_K_M], vae: [FLUX2_VAE] },
}

export const SDCPP_MODELS: StudioEngineModelSpec[] = [
  {
    id: FLUX_ID, kind: "image", audioKind: null, label: "FLUX.2 klein 4B (Q4_0)", descriptionKey: "studio.engines.model.flux2-klein",
    languages: [], voices: [],
    source: {
      type: "hf",
      files: [
        FLUX2_KLEIN_Q4_0,
        QWEN3_4B_Q4_K_M,
        // Byte-identical to the VAE of the non-commercial FLUX.2-dev repo: the owner confirms its terms before this is commercialOk.
        FLUX2_VAE,
      ],
    },
    diskBytes: 5_293_871_164, ramBytes: 10 * GiB,
    license: "Apache-2.0 (VAE terms to confirm)", commercialOk: null, tier: "default",
    // 512 px, 4 steps: 163 s at 8 threads (spike). 1024 px: 284 s.
    speed: { realTimeFactor: null, secondsPerItem: 163, measured: true },
  },
  {
    id: SD15_ID, kind: "image", audioKind: null, label: "Stable Diffusion 1.5 (Q8_0)", descriptionKey: "studio.engines.model.sd15",
    languages: [], voices: [],
    source: { type: "hf", files: [sdFile("second-state/stable-diffusion-v1-5-GGUF", "031b5f5df991", "stable-diffusion-v1-5-pruned-emaonly-Q8_0.gguf", 1_763_578_176, "d0555243938c62faeefb4ac93f6c7a053ad373a4290c5256bce229aeb193bf94")] },
    diskBytes: 1_763_578_176, ramBytes: 2 * GiB,
    license: "CreativeML OpenRAIL-M", commercialOk: true, tier: "light",
    speed: { realTimeFactor: null, secondsPerItem: 99, measured: true },
  },
]

/** What the TinyASR sidecar calls its one model; the languages come from the sidecar. */
export const TINYASR_MODEL: StudioEngineModelSpec = {
  id: "tinyasr", kind: "transcript", audioKind: null, label: "TinyASR", descriptionKey: "studio.engines.model.tinyasr", languages: [], voices: [],
  source: { type: "attached" }, diskBytes: 0, ramBytes: 0, license: "Apache-2.0", commercialOk: true, tier: "default",
  speed: { realTimeFactor: 0.03, secondsPerItem: null, measured: true },
}

/** The attached gora-tinyasr sidecar (deploy/tinyasr): recognition only. Before the voice server, so transcription starts with it. */
export const TINYASR_SPEC: StudioEngineSpec = {
  id: ENGINE_TINYASR, target: "server", runtime: "attach", api: "openai-audio", kinds: ["transcript"],
  image: null, innerPort: 8000, defaults: { memoryBytes: 0, threads: 0, idleStopSec: 0 }, lane: "attach", models: [],
}

/** The attached gora-speech sidecar: its models are whatever it lists (see drivers/attach-openai-audio.ts). */
export const VOICE_SERVER_SPEC: StudioEngineSpec = {
  id: ENGINE_VOICE_SERVER, target: "server", runtime: "attach", api: "openai-audio", kinds: ["audio", "transcript"],
  image: null, innerPort: 8000, defaults: { memoryBytes: 0, threads: 0, idleStopSec: 0 }, lane: "attach", models: [],
}

export const SPEACHES_SPEC: StudioEngineSpec = {
  id: ENGINE_SPEACHES, target: "server", runtime: "docker", api: "openai-audio", kinds: ["audio", "transcript"],
  image: { ...SPEACHES_IMAGE }, innerPort: 8000,
  // 4 threads: as fast as 8 for Whisper and gentler on the local LLMs (spike 4.1).
  defaults: { memoryBytes: 8 * GiB, threads: 4, idleStopSec: 15 * 60 }, lane: "light", models: SPEACHES_MODELS,
}

export const SDCPP_SPEC: StudioEngineSpec = {
  id: ENGINE_SDCPP, target: "server", runtime: "docker", api: "sdcpp", kinds: ["image"],
  image: { ref: SDCPP_IMAGE_REF, digest: "" }, innerPort: 1234,
  defaults: { memoryBytes: 12 * GiB, threads: 8, idleStopSec: 10 * 60 }, lane: "heavy", models: SDCPP_MODELS,
}

export const SERVER_ENGINE_SPECS: StudioEngineSpec[] = [VOICE_SERVER_SPEC, SPEACHES_SPEC, SDCPP_SPEC]

/** Known specs of speaches-served models, by speaches id: the attached engine borrows their licences and voices. */
export const KNOWN_SPEACHES_MODELS: ReadonlyMap<string, StudioEngineModelSpec> = new Map(SPEACHES_MODELS.map((m) => [m.id, m]))

export const specById = (id: string): StudioEngineSpec | undefined => SERVER_ENGINE_SPECS.find((s) => s.id === id)
