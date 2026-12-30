/**
 * Студия engines: the server's engine runtime as the job pipeline and the router use it (`StudioEngines`). It owns the
 * drivers, the persisted registry, the idle stop, the in-flight installs and the port allocator; a driver owns one engine's
 * container and files and nothing else.
 *
 * Installs run in the background: `install()` returns once the preflight passed (a refusal throws at once), progress is read
 * from `overview()`. A restart of Gora marks an interrupted install as an error; downloads resume on retry.
 */
import { join } from "node:path"
import type { StudioErrorCode, StudioKind, StudioModel, StudioTarget } from "../../../../shared/studio"
import type { StudioEngineLimitsInput, StudioEngineProgress, StudioEngineSpec, StudioEnginesOverview, StudioHfInspectInput, StudioHfInstallInput, StudioHfPlan, StudioHfPreview, StudioSdcppRun } from "../../../../shared/studio-engines"
import { createDockerOps, type DockerOps } from "./docker-ops"
import { allocatePort, canBind, parsePortRange, portsInDockerPs } from "../../local-models/ports"
import { kvRegistryStore as kvLocalModelsStore } from "../../local-models/registry"
import { asFailure, StudioFailure } from "../errors"
import { SERVER_ENGINE_SPECS, TINYASR_SPEC, VOICE_SERVER_SPEC, SPEACHES_SPEC, SDCPP_SPEC, ENGINE_TINYASR, ENGINE_VOICE_SERVER } from "./catalog-data"
import { AttachOpenAiAudioDriver, attachBaseUrl } from "./drivers/attach-openai-audio"
import { SdcppDriver } from "./drivers/docker-sdcpp"
import { SpeachesDriver } from "./drivers/docker-speaches"
import type { DriverDeps, EngineDriverExt, HostProbe } from "./drivers/types"
import { createEngineFetch, OriginRegistry, type EngineFetch } from "./engine-fetch"
import { IdleStopper } from "./idle"
import { createHfService } from "./hf/service"
import { toStudioModel } from "./models"
import { guardEnginesRoot, STAGING_DIRNAME } from "./paths"
import { checkRamMargin, dirBytes, freeDiskOf, readRamAvailable } from "./preflight"
import { DEFAULT_DISK_BUDGET_BYTES, EngineRegistry, kvEnginesStore, type EnginesRegistryStore } from "./registry"
import { containerNameFor, LABEL_ENGINE, type EnvLabel } from "./run-args"
import type { StudioEngines } from "./types"

export interface Acquired { baseUrl: string; apiKey: string | null; release(): void }

/** `StudioEngines` plus what the local adapter, the service wiring and the tests need beyond the frozen interface. */
export interface StudioEnginesLocal extends StudioEngines {
  /** `modelId` is the id inside the engine (sd.cpp keeps one resident model: asking for another switches it). */
  acquire(engineId: string, options?: { modelId?: string }): Promise<Acquired>
  /** The origin-checked request function bound to the engines Gora registered (the local adapter talks through it). */
  request: EngineFetch
  /** Where an engine's large answer is staged for Gora to move into the asset store. */
  stagingDir(): Promise<string>
  /** After a failed call: what killed the engine (out of memory, gone), or null. */
  diagnose(engineId: string): Promise<StudioErrorCode | null>
  /** The owner hides or shows the attached speech server in Студия. */
  setVoiceServerHidden(hidden: boolean): void
  setDiskBudget(bytes: number | null): void
  /** The recipe of an sd.cpp model: a user-added one carries its own; undefined for an unknown id (built-ins live in `SDCPP_RUNS`). */
  sdcppRun(modelId: string): StudioSdcppRun | undefined
  /** The reconcile timer (every 10 min). Returns the stop function; `dispose()` stops everything too. */
  startMaintenance(): () => void
  dispose(): void
}

export interface StudioEnginesDeps {
  /** The profile folder: engine data lives in `<profile>/studio-engines`. */
  profileDir: string
  env?: NodeJS.ProcessEnv
  docker?: DockerOps
  store?: EnginesRegistryStore
  fetch?: EngineFetch
  hfFetch?: typeof fetch
  /** The owner's Hugging Face token (a Gora secret); null when none. Used for gated repos only, sent to huggingface.co only. */
  hfToken?: () => Promise<string | null>
  /** The catalog cache must forget local-server models (WP-B passes `() => catalogs.forget("local-server")`). */
  onChange?: () => void
  now?: () => number
  host?: HostProbe
  /** Ports of the local LLMs (shared allocator range). */
  lmPorts?: () => Set<number>
  isPortFree?: (port: number) => Promise<boolean>
  healthTimeoutMs?: number
  healthPollMs?: number
  tmpDir?: string
  fetchRelease?: DriverDeps["fetchRelease"]
  reconcileEveryMs?: number
}

const DEFAULT_RECONCILE_MS = 10 * 60_000

function defaultHost(docker: DockerOps): HostProbe {
  let cgroup: { value: boolean; at: number } | null = null
  return {
    ramAvailableBytes: readRamAvailable,
    diskFreeBytes: (path) => freeDiskOf(path),
    dirBytes,
    async cgroupCpu() {
      if (cgroup && Date.now() - cgroup.at < 5 * 60_000) return cgroup.value
      cgroup = { value: await docker.cgroupCpu(), at: Date.now() }
      return cgroup.value
    },
  }
}

interface Job { abort: AbortController; done: Promise<void> }

export function createStudioEngines(deps: StudioEnginesDeps): StudioEnginesLocal {
  const env = deps.env ?? process.env
  const now = deps.now ?? Date.now
  const envLabel: EnvLabel = env.GORA_STUDIO_ENV === "qa" ? "qa" : "prod"
  const docker = deps.docker ?? createDockerOps()
  const registry = new EngineRegistry(deps.store ?? kvEnginesStore(), now)
  const origins = new OriginRegistry()
  const fetch = deps.fetch ?? createEngineFetch(origins)
  const host = deps.host ?? defaultHost(docker)
  const onChange = () => { try { deps.onChange?.() } catch { /* a catalog hook never fails an engine call */ } }
  const jobs = new Map<string, Job>()
  /** Bytes each model install in flight still has to write, by «engine:model». Counted by every later preflight and plan. */
  const reservations = new Map<string, number>()
  const reservedBytes = (exceptKey?: string): number => { let sum = 0; for (const [key, bytes] of reservations) if (key !== exceptKey) sum += bytes; return sum }
  let portLock: Promise<unknown> = Promise.resolve()
  let timer: NodeJS.Timeout | null = null

  const diskBudget = (): number => {
    const set = registry.settings().diskBudgetBytes
    if (set && set > 0) return set
    const gb = Number(env.GORA_STUDIO_ENGINES_DISK_GB)
    return gb > 0 ? gb * 1024 ** 3 : DEFAULT_DISK_BUDGET_BYTES
  }

  const lmPorts = deps.lmPorts ?? (() => {
    try { return new Set(kvLocalModelsStore().read().models.map((m) => m.port)) } catch { return new Set<number>() }
  })

  function allocate(): Promise<number> {
    const run = portLock.then(async () => {
      const range = parsePortRange(env.GORA_AGENT_DOCKER_PORTS)
      if (!range) throw new StudioFailure("engine-unavailable", "No agent Docker port range is configured")
      const taken = new Set<number>([
        ...registry.usedPorts(), ...lmPorts(),
        ...portsInDockerPs(await docker.basic.portLines().catch(() => [])),
        ...(await docker.labelledPorts(LABEL_ENGINE).catch(() => new Set<number>())),
      ])
      const port = await allocatePort(range, taken, deps.isPortFree ?? ((candidate) => canBind(candidate)))
      if (port === null) throw new StudioFailure("engine-unavailable", "No free port in the agent Docker range")
      return port
    })
    portLock = run.catch(() => undefined)
    return run
  }

  let driversPromise: Promise<Map<string, EngineDriverExt>> | null = null
  const drivers = (): Promise<Map<string, EngineDriverExt>> => {
    driversPromise ??= (async () => {
      const root = await guardEnginesRoot(deps.profileDir)
      const common: DriverDeps = {
        root, env, envLabel, registry, docker, host, origins, fetch, allocatePort: allocate, onChange, now, hfFetch: deps.hfFetch,
        healthTimeoutMs: deps.healthTimeoutMs, healthPollMs: deps.healthPollMs, tmpDir: deps.tmpDir, fetchRelease: deps.fetchRelease, diskBudgetBytes: diskBudget, hfToken: deps.hfToken, reservedBytes,
      }
      const map = new Map<string, EngineDriverExt>()
      if (attachBaseUrl(env, ENGINE_TINYASR)) map.set(TINYASR_SPEC.id, new AttachOpenAiAudioDriver(TINYASR_SPEC, { env, fetch, origins, registry }))
      map.set(VOICE_SERVER_SPEC.id, new AttachOpenAiAudioDriver(VOICE_SERVER_SPEC, { env, fetch, origins, registry }))
      map.set(SPEACHES_SPEC.id, new SpeachesDriver(SPEACHES_SPEC, common))
      map.set(SDCPP_SPEC.id, new SdcppDriver(SDCPP_SPEC, common))
      return map
    })()
    driversPromise.catch(() => { driversPromise = null })
    return driversPromise
  }
  const driverOf = async (id: string): Promise<EngineDriverExt> => {
    const driver = (await drivers()).get(id)
    if (!driver) throw new StudioFailure("bad-request", "Unknown engine")
    return driver
  }

  const idle = new IdleStopper({
    idleStopSec: (id) => registry.get(id)?.limits.idleStopSec ?? 0,
    stop: async (id) => { const driver = await driverOf(id); if (driver.spec.runtime === "docker") await driver.stop() },
    now,
    onError: (id, error) => console.error(`[studio-engines] idle stop of ${id} failed:`, error),
  })

  function background(key: string, run: (signal: AbortSignal, onProgress: (p: StudioEngineProgress) => void) => Promise<void>): Promise<void> {
    if (jobs.has(key)) return Promise.resolve()
    const abort = new AbortController()
    let started!: () => void
    const passedPreflight = new Promise<void>((resolve) => { started = resolve })
    const done = run(abort.signal, (p) => { if (p.phase !== "preflight") started() })
    const tracked = done.then(() => undefined, (error) => { if (!abort.signal.aborted) console.error(`[studio-engines] ${key} failed:`, error instanceof Error ? error.message : error); throw error })
    const settled = tracked.catch(() => undefined).finally(() => { jobs.delete(key); started() })
    jobs.set(key, { abort, done: settled })
    // A refusal (preflight, missing docker) throws to the caller; anything later shows in overview().
    return Promise.race([tracked, passedPreflight])
  }

  function requireIdle(id: string, what: string): void {
    if (idle.refs(id) > 0) throw new StudioFailure("engine-starting", `The engine is in use: ${what} later`)
  }

  /** `committed`: count the bytes running installs have not written yet as used (for a plan; the overview shows the plain figures). */
  async function hostOverview(committed = false): Promise<StudioEnginesOverview["host"]> {
    const rootPath = await guardEnginesRoot(deps.profileDir)
    const [ram, free, used, cgroupCpu] = await Promise.all([host.ramAvailableBytes(), host.diskFreeBytes(rootPath).catch(() => 0), host.dirBytes(rootPath), host.cgroupCpu()])
    const reserved = committed ? reservedBytes() : 0
    return { ramAvailableBytes: ram, diskFreeBytes: Math.max(0, free - reserved), diskBudgetBytes: diskBudget(), diskUsedBytes: used + reserved, cgroupCpu }
  }

  const hf = createHfService({
    api: { fetch: deps.hfFetch, ...(deps.hfToken ? { token: deps.hfToken } : {}) },
    host: () => hostOverview(true),
    now,
    async engine(engineId) {
      const driver = (await drivers()).get(engineId)
      if (!driver || driver.spec.runtime !== "docker") return null
      const record = registry.get(engineId)
      return { installed: record?.status === "installed", memoryBytes: record?.limits.memoryBytes ?? driver.spec.defaults.memoryBytes, modelIds: new Set(driver.allModels().map((m) => m.id)) }
    },
  })

  /** What an install that cannot start says: the first reason decides the code, every key is listed for the log. */
  function refusal(plan: StudioHfPlan): StudioFailure {
    const keys = plan.reasons.map((r) => r.key)
    const first = keys[0] ?? ""
    const code = first === "studioHf.needsToken" ? "unauthorized" : first === "studioHf.engineNotInstalled" ? "engine-not-installed" : first.startsWith("studio.engines.preflight") || first === "studioHf.needsMoreRam" ? "engine-unavailable" : first === "studioHf.modelTooLarge" ? "too-large" : "bad-request"
    return new StudioFailure(code, `The model cannot be added: ${keys.join(", ")}`)
  }

  const service: StudioEnginesLocal = {
    request: fetch,
    async stagingDir() { return join(await guardEnginesRoot(deps.profileDir), STAGING_DIRNAME) },

    async overview(): Promise<StudioEnginesOverview> {
      const all = await drivers().catch(() => null)
      if (!all) {
        return { specs: SERVER_ENGINE_SPECS, engines: [], host: { ramAvailableBytes: 0, diskFreeBytes: 0, diskBudgetBytes: diskBudget(), diskUsedBytes: 0, cgroupCpu: false } }
      }
      const entries = [...all.values()]
      const engines = await Promise.all(entries.map(async (driver) => {
        const status = await driver.state()
        return { ...status, usage: { ...status.usage, lastUsedAt: idle.lastUsedAt(driver.spec.id) ?? status.usage.lastUsedAt } }
      }))
      const specs: StudioEngineSpec[] = await Promise.all(entries.map(async (driver) => (driver.spec.runtime === "attach" ? { ...driver.spec, models: await driver.discover().catch(() => []) } : { ...driver.spec, models: driver.allModels() })))
      return { specs, engines, host: await hostOverview() }
    },

    async install(id) {
      const driver = await driverOf(id)
      await background(`install:${id}`, (signal, onProgress) => driver.install(onProgress, signal))
    },

    async cancelInstall(id) {
      for (const [key, job] of jobs) {
        if (key === `install:${id}` || key.startsWith(`model:${id}:`)) { job.abort.abort(new StudioFailure("canceled", null)); await job.done }
      }
    },

    hfInspect: (input: StudioHfInspectInput): Promise<StudioHfPreview> => hf.inspect(input),
    hfPlan: (input: StudioHfInstallInput): Promise<StudioHfPlan> => hf.plan(input),

    async hfInstall(input: StudioHfInstallInput) {
      const prepared = await hf.prepare(input)
      if (!prepared.plan.ok) throw refusal(prepared.plan)
      const driver = await driverOf(prepared.engineId)
      const modelId = prepared.spec.id
      registry.setUserModel(prepared.engineId, prepared.spec)
      try {
        await service.installModel(prepared.engineId, modelId)
      } catch (error) {
        // Refused before it started (space, memory, busy): nothing of it stays. A later failure keeps the record so the owner can retry or remove it.
        if (registry.get(prepared.engineId)?.models[modelId]?.state !== "error") registry.dropUserModel(prepared.engineId, modelId)
        throw error
      }
      void driver
      return { engineId: prepared.engineId, modelId }
    },

    sdcppRun(modelId) {
      return registry.get("sdcpp")?.userModels?.[modelId]?.sdcppRun
    },

    async remove(id, removeImage) {
      const driver = await driverOf(id)
      requireIdle(id, "remove it")
      await service.cancelInstall(id)
      await driver.remove({ removeImage })
      idle.forget(id)
      onChange()
    },

    async installModel(id, modelId) {
      const driver = await driverOf(id)
      await background(`model:${id}:${modelId}`, async (signal, onProgress) => {
        // The reservation is taken in the synchronous part of the job, before any await: two installs cannot both pass on the same free bytes.
        const key = `${id}:${modelId}`
        const model = driver.allModels().find((m) => m.id === modelId)
        if (model) reservations.set(key, model.diskBytes)
        const release = idle.acquire(id)
        try {
          await driver.installModel(modelId, (p) => {
            // What is already on the disk is counted by the disk figures: the reservation shrinks as bytes arrive.
            if (model && p.phase === "downloading" && p.total) reservations.set(key, Math.max(0, p.total - p.bytes))
            onProgress(p)
          }, signal)
        } finally { release(); reservations.delete(key) }
      })
    },

    async removeModel(id, modelId) {
      const driver = await driverOf(id)
      requireIdle(id, "remove the model")
      await driver.removeModel(modelId)
      onChange()
    },

    async start(id) {
      const driver = await driverOf(id)
      // A failed install is retried as an install: it resumes, re-creates the container and shows the new reason, not the first one.
      if (registry.get(id)?.status === "error") return service.install(id)
      await driver.start()
      idle.arm(id)
    },

    async stop(id) {
      const driver = await driverOf(id)
      requireIdle(id, "stop it")
      await driver.stop()
    },

    async setLimits(input: StudioEngineLimitsInput) {
      const driver = await driverOf(input.engineId)
      if (driver.spec.runtime !== "docker") throw new StudioFailure("unsupported", "This engine has no limits to set")
      const record = registry.get(input.engineId)
      if (!record) throw new StudioFailure("engine-not-installed", "The engine is not installed")
      const heavy = (input.memoryBytes !== undefined && input.memoryBytes !== record.limits.memoryBytes) || (input.threads !== undefined && input.threads !== record.limits.threads)
      if (heavy) requireIdle(input.engineId, "change its limits")
      // A raised cap must fit in what the host can lend: the growth is what the engine newly takes.
      if (input.memoryBytes !== undefined && input.memoryBytes > record.limits.memoryBytes) checkRamMargin(await host.ramAvailableBytes(), input.memoryBytes - record.limits.memoryBytes)
      registry.update(input.engineId, (r) => {
        r.limits = { memoryBytes: input.memoryBytes ?? r.limits.memoryBytes, threads: input.threads ?? r.limits.threads, idleStopSec: input.idleStopSec ?? r.limits.idleStopSec }
      })
      if (heavy) await driver.applyLimits()
      idle.arm(input.engineId)
    },

    async models(kind: StudioKind, target: StudioTarget): Promise<StudioModel[]> {
      if (target !== "server") return []
      const all = await drivers().catch(() => null)
      if (!all) return []
      const result: StudioModel[] = []
      for (const driver of all.values()) {
        if (!driver.spec.kinds.includes(kind)) continue
        if (driver.spec.runtime === "attach") {
          if (driver.spec.id === ENGINE_VOICE_SERVER && registry.settings().voiceServerHidden) continue
          for (const m of await driver.discover().catch(() => [])) if (m.kind === kind) result.push(toStudioModel(driver.spec, m))
          continue
        }
        const record = registry.get(driver.spec.id)
        if (!record || record.status !== "installed") continue
        for (const m of driver.allModels()) if (m.kind === kind && record.models[m.id]?.state === "ready") result.push(toStudioModel(driver.spec, m))
      }
      return result
    },

    async acquire(engineId, options) {
      const driver = await driverOf(engineId)
      if (engineId === ENGINE_VOICE_SERVER && registry.settings().voiceServerHidden) throw new StudioFailure("engine-unavailable", "The speech server is hidden")
      if (options?.modelId && driver.spec.runtime === "docker" && !driver.hasModelReady(options.modelId)) throw new StudioFailure("engine-not-installed", "That model is not installed")
      const release = idle.acquire(engineId)
      try {
        await driver.ensureRunning(options?.modelId ?? null)
        const endpoint = await driver.endpoint()
        if (driver.spec.runtime === "docker") registry.update(engineId, (r) => { r.lastUsedAt = now() })
        return { ...endpoint, release }
      } catch (error) {
        release()
        if (error instanceof StudioFailure) throw error
        const code = await driver.diagnose().catch(() => null)
        throw code === "engine-out-of-memory" ? new StudioFailure(code, "The engine ran out of memory: raise its limit or pick a lighter model") : asFailure(error)
      }
    },

    async reconcile() {
      if (!jobs.size) registry.recoverInterrupted("Interrupted by a restart; the install continues where it stopped")
      const all = await drivers()
      for (const driver of all.values()) {
        try {
          const actions = await driver.reconcile()
          if (actions.length) console.warn(`[studio-engines] ${driver.spec.id}: ${actions.join("; ")}`)
          if (driver.spec.runtime === "docker" && registry.get(driver.spec.id)?.status === "installed" && (await docker.basic.state(containerNameFor(envLabel, driver.spec.id)).catch(() => "missing")) === "running") idle.arm(driver.spec.id)
        } catch (error) {
          console.error(`[studio-engines] reconcile of ${driver.spec.id} failed:`, error instanceof Error ? error.message : error)
        }
      }
    },

    async onRestartInterrupted(engineId) {
      const driver = await driverOf(engineId)
      if (driver.spec.runtime === "docker") await driver.restartForOrphan()
    },

    async diagnose(engineId) { return (await driverOf(engineId)).diagnose() },
    setVoiceServerHidden(hidden) { registry.setSettings({ voiceServerHidden: hidden }); onChange() },
    setDiskBudget(bytes) { registry.setSettings({ diskBudgetBytes: bytes && bytes > 0 ? bytes : null }) },

    startMaintenance() {
      if (timer) return () => undefined
      timer = setInterval(() => { service.reconcile().catch((error) => console.error("[studio-engines] reconcile failed:", error instanceof Error ? error.message : error)) }, deps.reconcileEveryMs ?? DEFAULT_RECONCILE_MS)
      timer.unref?.()
      return () => { if (timer) clearInterval(timer); timer = null }
    },

    dispose() {
      if (timer) clearInterval(timer)
      timer = null
      idle.dispose()
      for (const job of jobs.values()) job.abort.abort()
    },
  }
  return service
}
