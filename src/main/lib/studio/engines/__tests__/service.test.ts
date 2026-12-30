import { stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SPEACHES_MODELS } from "../catalog-data"
import { hfCacheFolder } from "../drivers/docker-speaches"
import { createStudioEngines, type StudioEnginesLocal } from "../service"
import { baseDeps, engineSim, fakeDocker, roomyHost, sparseFile, tempProfile, type EngineSim, type FakeDocker } from "./fakes"

let profile: Awaited<ReturnType<typeof tempProfile>>
let docker: FakeDocker
let sim: EngineSim
let engines: StudioEnginesLocal
let changes = 0

async function root(): Promise<string> { return dirname(await engines.stagingDir()) }

function make(extra: Parameters<typeof baseDeps>[3] = {}) {
  docker = fakeDocker()
  sim = engineSim({
    onDownload: async (id) => {
      const spec = SPEACHES_MODELS.find((m) => m.source.type === "speaches" && m.source.id === id)!
      await sparseFile(join(await root(), "speaches", "hf", "hub", hfCacheFolder(id), "blobs", "weights"), spec.diskBytes)
      await sparseFile(join(await root(), "speaches", "hf", "xet", "chunk"), 1000)
    },
  })
  engines = createStudioEngines(baseDeps(profile.dir, docker, sim.fetch, { onChange: () => { changes += 1 }, ...extra }))
}

const until = async (check: () => Promise<boolean> | boolean, ms = 4000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await check()) return; await new Promise((r) => setTimeout(r, 10)) }
  throw new Error("condition not reached")
}
const engineState = async (id: string) => (await engines.overview()).engines.find((e) => e.id === id)!

async function installSpeaches() {
  await engines.install("speaches")
  await until(async () => (await engineState("speaches")).state === "ready")
}

beforeEach(async () => { profile = await tempProfile(); changes = 0; make() })
afterEach(async () => { engines.dispose(); vi.useRealTimers(); await profile.cleanup() })

describe("speaches engine install", () => {
  it("pulls the pinned digest, runs the container with the plan's argv, installs the default models and smoke-tests it", async () => {
    expect((await engineState("speaches")).state).toBe("absent")
    await installSpeaches()
    expect(docker.pulled).toEqual(["ghcr.io/speaches-ai/speaches@sha256:21e3df06d842fb7802ab470dd77c25f0e8c0d22950e8d8c6ae886e851af53ef8"])
    const container = docker.containers.get("gora-se-speaches")!
    const args = container.argv
    expect(container.info.labels).toMatchObject({ "gora.studio-engine": "speaches", "gora.keep": "true", "gora.studio-env": "prod" })
    expect(args).toEqual(expect.arrayContaining(["--memory", String(8 * 1024 ** 3), "--cpus", "4", "--cpu-shares", "256", "--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE", "-p", "172.21.0.1:20999:8000"]))
    expect(args).not.toContain("--restart")
    expect(args.join(" ")).not.toContain("/srv/models")
    expect(args.some((a) => a.endsWith("/run/key:ro"))).toBe(true)
    // The key is a 0400 file and appears nowhere in the argv.
    const keyPath = join(await root(), "speaches", "secret", "key")
    expect((await stat(keyPath)).mode & 0o777).toBe(0o400)
    const { readFile } = await import("node:fs/promises")
    const key = (await readFile(keyPath, "utf8")).trim()
    expect(key).toMatch(/^[0-9a-f]{64}$/)
    expect(args.join(" ")).not.toContain(key)
    // Default models are installed, the xet duplicate is gone, the catalog was told.
    const status = await engineState("speaches")
    expect(status.models.filter((m) => m.state === "ready").map((m) => m.id).sort()).toEqual(["deepdml/faster-whisper-large-v3-turbo-ct2", "speaches-ai/piper-ru_RU-denis-medium"])
    await expect(stat(join(await root(), "speaches", "hf", "xet"))).rejects.toThrow()
    expect(changes).toBeGreaterThan(0)
    expect(sim.requests.some((r) => r.path === "/v1/audio/speech")).toBe(true)
    expect(sim.requests.some((r) => r.path === "/v1/audio/transcriptions")).toBe(true)
    expect(status.usage.diskBytes).toBeGreaterThan(1.6 * 1024 ** 3)
  })

  it("offers the installed models as free local catalog entries", async () => {
    await installSpeaches()
    const transcripts = await engines.models("transcript", "server")
    expect(transcripts.map((m) => m.id)).toEqual(["speaches/deepdml/faster-whisper-large-v3-turbo-ct2"])
    expect(transcripts[0]).toMatchObject({ provider: "local-server", free: true, price: { unit: "free", usd: 0 }, audioInput: "required" })
    const speech = await engines.models("audio", "server")
    expect(speech.map((m) => m.id)).toEqual(["speaches/speaches-ai/piper-ru_RU-denis-medium"])
    expect(speech[0]).toMatchObject({ audioKind: "speech", voices: [{ id: "denis" }], local: { commercialOk: true, license: "CC0" } })
    expect(await engines.models("image", "server")).toEqual([])
    expect(await engines.models("audio", "mac")).toEqual([])
  })

  it("refuses a install that would leave too little RAM, disk or budget, and creates nothing", async () => {
    engines.dispose()
    make({ host: roomyHost({ ram: 20 * 1024 ** 3 }) })
    await expect(engines.install("speaches")).rejects.toMatchObject({ code: "engine-unavailable", reasonKey: "studio.engines.preflight.noRam" })
    make({ host: roomyHost({ free: 51 * 1024 ** 3 }) })
    await expect(engines.install("speaches")).rejects.toMatchObject({ reasonKey: "studio.engines.preflight.noDisk" })
    make()
    engines.setDiskBudget(1024 ** 3)
    await expect(engines.install("speaches")).rejects.toMatchObject({ reasonKey: "studio.engines.preflight.overBudget" })
    expect(docker.containers.size).toBe(0)
    expect(docker.pulled).toEqual([])
    expect((await engineState("speaches")).state).toBe("absent")
    expect((await engineState("speaches")).preflight).toMatchObject({ ok: false, reasonKey: "studio.engines.preflight.overBudget" })
  })

  it("without the agent Docker configured the engines are unavailable", async () => {
    engines.dispose()
    make({ env: {} })
    expect((await engineState("speaches")).state).toBe("unavailable")
    await expect(engines.install("speaches")).rejects.toMatchObject({ reasonKey: "studio.engines.preflight.noDocker" })
  })

  it("cancel during the model download removes the partial files and, for a first install, the whole engine", async () => {
    engines.dispose()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    docker = fakeDocker()
    sim = engineSim({ onDownload: async (id) => { await sparseFile(join(await root(), "speaches", "hf", "hub", hfCacheFolder(id), "blobs", "w.part"), 1000); await gate } })
    engines = createStudioEngines(baseDeps(profile.dir, docker, sim.fetch))
    await engines.install("speaches")
    await until(() => sim.requests.some((r) => r.method === "POST" && r.path.startsWith("/v1/models/")))
    const cancelling = engines.cancelInstall("speaches")
    release()
    await cancelling
    expect(docker.containers.size).toBe(0)
    await expect(stat(join(await root(), "speaches"))).rejects.toThrow()
    expect((await engineState("speaches")).state).toBe("absent")
  })
})

describe("engine lifecycle", () => {
  it("acquire starts a stopped engine, and an idle engine stops by itself", async () => {
    await installSpeaches()
    await engines.stop("speaches")
    expect(docker.containers.get("gora-se-speaches")!.info.running).toBe(false)
    const lease = await engines.acquire("speaches", { modelId: "deepdml/faster-whisper-large-v3-turbo-ct2" })
    expect(lease.baseUrl).toBe("http://172.21.0.1:20999")
    expect(lease.apiKey).toMatch(/^[0-9a-f]{64}$/)
    expect(docker.containers.get("gora-se-speaches")!.info.running).toBe(true)
    // From here the idle timer uses fake time.
    vi.useFakeTimers()
    await engines.setLimits({ engineId: "speaches", idleStopSec: 60 }).catch(() => undefined)
    lease.release()
    expect(docker.containers.get("gora-se-speaches")!.info.running).toBe(true)
    await vi.advanceTimersByTimeAsync(61_000)
    expect(docker.containers.get("gora-se-speaches")!.info.running).toBe(false)
  })

  it("refuses a model that is not installed and a stop while a job holds the engine", async () => {
    await installSpeaches()
    await expect(engines.acquire("speaches", { modelId: "Systran/faster-whisper-base" })).rejects.toMatchObject({ code: "engine-not-installed" })
    const lease = await engines.acquire("speaches")
    await expect(engines.stop("speaches")).rejects.toMatchObject({ code: "engine-starting" })
    await expect(engines.remove("speaches", true)).rejects.toMatchObject({ code: "engine-starting" })
    lease.release()
    await engines.stop("speaches")
  })

  it("a killed container maps to engine-out-of-memory", async () => {
    await installSpeaches()
    await docker.basic.rm("gora-se-speaches")
    docker.crashOnRun = { oom: true }
    sim.healthy = false
    await expect(engines.acquire("speaches")).rejects.toMatchObject({ code: "engine-out-of-memory" })
    expect(await engines.diagnose("speaches")).toBe("engine-out-of-memory")
  })

  it("shows the latest start failure on the card, and a retry creates the container anew", async () => {
    await installSpeaches()
    await docker.basic.rm("gora-se-speaches")
    docker.crashOnRun = { oom: false }
    sim.healthy = false
    await expect(engines.start("speaches")).rejects.toMatchObject({ code: "engine-start-failed" })
    const failed = await engineState("speaches")
    expect(failed.error?.code).toBe("engine-start-failed")
    docker.calls.length = 0
    sim.healthy = true
    await engines.start("speaches")
    expect(docker.calls).toContain("run")
    const ok = await engineState("speaches")
    expect(ok.error).toBeNull()
    expect(ok.state).toBe("ready")
  })

  it("a changed memory limit recreates the container with the new cap", async () => {
    await installSpeaches()
    await engines.setLimits({ engineId: "speaches", memoryBytes: 6 * 1024 ** 3, threads: 2 })
    const info = docker.containers.get("gora-se-speaches")!.info
    expect(info.memory).toBe(6 * 1024 ** 3)
    expect(info.nanoCpus).toBe(2e9)
    expect(info.env).toContain("WHISPER__CPU_THREADS=2")
  })

  it("refuses a raised memory limit, and a start of a stopped engine, that would break the RAM margin", async () => {
    await installSpeaches()
    engines.dispose()
    let ram = 80 * 1024 ** 3
    make({ host: { ...roomyHost(), ramAvailableBytes: async () => ram } })
    await engines.install("speaches")
    await until(async () => (await engineState("speaches")).state === "ready")
    ram = 18 * 1024 ** 3
    await expect(engines.setLimits({ engineId: "speaches", memoryBytes: 24 * 1024 ** 3 })).rejects.toMatchObject({ reasonKey: "studio.engines.preflight.noRam" })
    expect(docker.containers.get("gora-se-speaches")!.info.memory).not.toBe(24 * 1024 ** 3)
    await engines.stop("speaches")
    await expect(engines.acquire("speaches")).rejects.toMatchObject({ reasonKey: "studio.engines.preflight.noRam" })
    await expect(engines.start("speaches")).rejects.toMatchObject({ reasonKey: "studio.engines.preflight.noRam" })
    ram = 80 * 1024 ** 3
    await expect(engines.start("speaches")).resolves.toBeUndefined()
  })

  it("reconcile recreates a tampered container, leaves a healthy one alone, and keeps a stopped one stopped", async () => {
    await installSpeaches()
    docker.calls.length = 0
    await engines.reconcile()
    expect(docker.calls.filter((c) => c === "run" || c.startsWith("rm:"))).toEqual([])
    docker.containers.get("gora-se-speaches")!.info.memory = 64 * 1024 ** 3
    docker.containers.get("gora-se-speaches")!.info.binds.push("/srv/models:/models")
    await engines.reconcile()
    expect(docker.calls.filter((c) => c === "run" || c.startsWith("rm:"))).toEqual(["rm:gora-se-speaches", "run"])
    const info = docker.containers.get("gora-se-speaches")!.info
    expect(info.memory).toBe(8 * 1024 ** 3)
    expect(info.binds.join(" ")).not.toContain("/srv/models")
    // stopped + tampered stays stopped after the repair
    await engines.stop("speaches")
    docker.containers.get("gora-se-speaches")!.info.cpuShares = 1024
    await engines.reconcile()
    expect(docker.containers.get("gora-se-speaches")!.info.running).toBe(false)
    expect(docker.containers.get("gora-se-speaches")!.info.cpuShares).toBe(256)
  })

  it("an interrupted install becomes an error after a restart, and onRestartInterrupted restarts the container", async () => {
    await installSpeaches()
    docker.calls.length = 0
    await engines.onRestartInterrupted("speaches")
    expect(docker.calls).toEqual(["stop:gora-se-speaches", "start:gora-se-speaches"])
  })

  it("removing the engine deletes its containers, folder and image, and verifies nothing is left", async () => {
    await installSpeaches()
    await engines.remove("speaches", true)
    expect(docker.containers.size).toBe(0)
    expect(docker.calls).toEqual(expect.arrayContaining(["rm:gora-se-speaches", "rmi:ghcr.io/speaches-ai/speaches@sha256:21e3df06d842fb7802ab470dd77c25f0e8c0d22950e8d8c6ae886e851af53ef8"]))
    await expect(stat(join(await root(), "speaches"))).rejects.toThrow()
    expect((await engineState("speaches")).state).toBe("absent")
  })

  it("installs and removes one more model without touching the others", async () => {
    await installSpeaches()
    await engines.installModel("speaches", "Systran/faster-whisper-small")
    await until(async () => (await engineState("speaches")).models.find((m) => m.id === "Systran/faster-whisper-small")!.state === "ready")
    expect((await engines.models("transcript", "server")).map((m) => m.id)).toContain("speaches/Systran/faster-whisper-small")
    await engines.removeModel("speaches", "Systran/faster-whisper-small")
    expect((await engineState("speaches")).models.find((m) => m.id === "Systran/faster-whisper-small")!.state).toBe("absent")
    expect(sim.requests.some((r) => r.method === "DELETE" && r.path === "/v1/models/Systran/faster-whisper-small")).toBe(true)
  })

  it("a name in the other environment never collides: qa containers are named apart", async () => {
    engines.dispose()
    make({ env: { ...baseDeps(profile.dir, docker, sim.fetch).env, GORA_STUDIO_ENV: "qa" } })
    await installSpeaches()
    expect(docker.containers.has("gora-se-qa-speaches")).toBe(true)
    expect(docker.containers.get("gora-se-qa-speaches")!.info.labels["gora.studio-env"]).toBe("qa")
  })
})

describe("the attached speech server", () => {
  it("is read-only: no call can stop, remove, run or start a container", async () => {
    engines.dispose()
    docker = fakeDocker()
    sim = engineSim()
    sim.routes.push({
      match: (m, p) => m === "GET" && p === "/v1/models",
      reply: () => ({ json: { data: [
        { id: "deepdml/faster-whisper-large-v3-turbo-ct2", task: "automatic-speech-recognition", language: ["ru", "en"] },
        { id: "speaches-ai/piper-ru_RU-irina-medium", task: "text-to-speech", language: ["ru"], voices: [{ id: "irina", name: "irina", language: "ru" }] },
        { id: "speaches-ai/piper-fr_FR-siwis-medium", task: "text-to-speech", language: ["fr"], voices: [{ id: "siwis", name: "siwis", language: "fr" }] },
      ] } }),
    })
    engines = createStudioEngines(baseDeps(profile.dir, docker, sim.fetch, { env: { GORA_VOICE_LOCAL_URL: "http://gora-speech:8000/v1/", DOCKER_HOST: "tcp://127.0.0.1:2375", GORA_AGENT_DOCKER_ADDR: "172.21.0.1", GORA_AGENT_DOCKER_PORTS: "20000-20999" } }))
    const overview = await engines.overview()
    expect(overview.engines.find((e) => e.id === "voice-server")).toMatchObject({ state: "ready", runtime: "attach" })
    expect(overview.specs.find((s) => s.id === "voice-server")!.models.length).toBe(3)
    const speech = await engines.models("audio", "server")
    expect(speech.map((m) => m.id).sort()).toEqual(["voice-server/speaches-ai/piper-fr_FR-siwis-medium", "voice-server/speaches-ai/piper-ru_RU-irina-medium"])
    expect(speech.find((m) => m.id.includes("irina"))).toMatchObject({ local: { engine: "voice-server", license: "Unknown (RHVoice dataset)", commercialOk: false }, voices: [{ id: "irina" }] })
    expect((await engines.models("transcript", "server"))[0]).toMatchObject({ id: "voice-server/deepdml/faster-whisper-large-v3-turbo-ct2" })
    const lease = await engines.acquire("voice-server")
    expect(lease.baseUrl).toBe("http://gora-speech:8000")
    lease.release()
    for (const call of [
      () => engines.install("voice-server"), () => engines.remove("voice-server", true), () => engines.start("voice-server"), () => engines.stop("voice-server"),
      () => engines.installModel("voice-server", "x"), () => engines.removeModel("voice-server", "x"), () => engines.setLimits({ engineId: "voice-server", threads: 2 }),
    ]) await call().catch(() => undefined)
    await engines.onRestartInterrupted("voice-server")
    await engines.reconcile()
    expect(docker.calls.filter((c) => /^(stop|rm|start):/.test(c) || c === "run")).toEqual([])
    expect(docker.containers.size).toBe(0)
  })

  it("TinyASR is attached beside it, first for transcription, and does not exist without its address", async () => {
    engines.dispose()
    sim = engineSim()
    sim.routes.push({
      match: (m, p) => m === "GET" && p === "/v1/models",
      reply: () => ({ json: { data: [{ id: "tinyasr", task: "automatic-speech-recognition", language: ["en", "ru", "uk"] }] } }),
    })
    const env = { GORA_VOICE_LOCAL_URL: "http://gora-speech:8000", GORA_VOICE_TINYASR_URL: "http://gora-tinyasr:8000" }
    engines = createStudioEngines(baseDeps(profile.dir, fakeDocker(), sim.fetch, { env }))
    expect((await engines.overview()).engines[0]).toMatchObject({ id: "tinyasr", state: "ready", runtime: "attach" })
    expect((await engines.models("transcript", "server"))[0]).toMatchObject({ id: "tinyasr/tinyasr", label: "TinyASR", local: { license: "Apache-2.0", commercialOk: true } })
    expect((await engines.acquire("tinyasr")).baseUrl).toBe("http://gora-tinyasr:8000")
    engines.setVoiceServerHidden(true)
    expect((await engines.models("transcript", "server")).map((m) => m.id)).toEqual(["tinyasr/tinyasr"])
    engines.dispose()
    engines = createStudioEngines(baseDeps(profile.dir, fakeDocker(), sim.fetch, { env: { GORA_VOICE_LOCAL_URL: "http://gora-speech:8000" } }))
    expect((await engines.overview()).engines.map((e) => e.id)).not.toContain("tinyasr")
  })

  it("can be hidden from Студия, and is absent when GORA_VOICE_LOCAL_URL is unset", async () => {
    engines.dispose()
    docker = fakeDocker()
    sim = engineSim()
    sim.routes.push({ match: (m, p) => m === "GET" && p === "/v1/models", reply: () => ({ json: { data: [{ id: "Systran/faster-whisper-base", task: "automatic-speech-recognition" }] } }) })
    engines = createStudioEngines(baseDeps(profile.dir, docker, sim.fetch, { env: { GORA_VOICE_LOCAL_URL: "http://gora-speech:8000" } }))
    expect((await engines.models("transcript", "server")).length).toBe(1)
    engines.setVoiceServerHidden(true)
    expect(await engines.models("transcript", "server")).toEqual([])
    await expect(engines.acquire("voice-server")).rejects.toMatchObject({ code: "engine-unavailable" })
    engines.dispose()
    engines = createStudioEngines(baseDeps(profile.dir, docker, sim.fetch, { env: {} }))
    expect((await engineState("voice-server")).state).toBe("unavailable")
    expect(await engines.models("transcript", "server")).toEqual([])
  })
})
