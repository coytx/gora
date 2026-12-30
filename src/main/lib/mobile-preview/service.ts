/**
 * «Телефон»: one Android emulator per project in the agent Docker, started on demand and stopped when idle.
 *
 * Lifecycle: start (preflight -> heavy-job slot -> `docker run` -> boot watch through the container's status.json) ->
 * ready -> stop (the owner, an agent, or the idle timer). One device per project; at most `maxDevices` on the machine.
 * The device is driven by adb inside the container (./adb.ts); its screen is a noVNC page on the published port, which
 * the panel opens through the server preview proxy (the port lies in the agent Docker range).
 *
 * Every dependency is injected so the whole thing runs against a fake Docker in tests.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createHash, randomBytes } from "node:crypto"
import { dirname, join } from "node:path"
import { freemem } from "node:os"
import {
  MOBILE_ERROR_HINTS, MOBILE_IDLE_DEFAULT_MINUTES, MOBILE_MAX_DEVICES_DEFAULT, MOBILE_MAX_LIFETIME_MINUTES, MOBILE_MEMORY_BYTES, MOBILE_PROFILES, isMobileProfileId,
  type MobileDeviceStatus, type MobileErrorCode, type MobileKey, type MobilePhase, type MobileProfileId,
} from "../../../shared/mobile-preview"
import { allocatePort, parsePortRange, portsInDockerPs, type PortRange } from "../local-models/ports"
import { createDockerClient, type DockerClient, type DockerExec } from "../local-models/docker"
import { isAgentDockerEnabled } from "../server-runtime/docker-guide"
import { createAdb, describeElement, parseUiDump, AdbError, type Adb, type UiElement } from "./adb"
import { ApkError, listApks, prepareApk, type ApkCandidate } from "./apk"
import { resolveSdkLayout } from "./installer"
import { buildMobileRun, containerNameFor, LABEL_PORT, LABEL_PROFILE, LABEL_PROJECT, NETWORK_NAME } from "./run-args"

export class MobileError extends Error {
  constructor(readonly code: MobileErrorCode, message?: string, readonly extra: Record<string, unknown> = {}) {
    super(message ?? MOBILE_ERROR_HINTS[code])
  }
}

export interface SlotGrant { granted: boolean; id: string; position: number | null }

export interface SlotPort {
  /** Join the heavy-job queue (a repeated call of the same owner keeps its waiting place); granted:false means it waits. */
  acquire(owner: string, label: string, memMb: number): SlotGrant
  /** The ticket's current state; null when it is gone (expired or released). */
  poll(id: string): SlotGrant | null
  release(id: string): void
  renew(id: string): void
}

export interface MobileServiceDeps {
  exec: DockerExec
  env: NodeJS.ProcessEnv
  /** The Gora profile folder (`GORA_PROFILE`): device state lives in `<profile>/mobile-preview/<key>`. */
  profileDir: string
  now(): number
  sleep(ms: number): Promise<void>
  ramAvailable(): Promise<number>
  slots: SlotPort
  pathExists(path: string): Promise<boolean>
  /** Writes entry.py and index.html into the folder. */
  writeEntryFiles(dir: string): Promise<void>
  /** Milliseconds between boot checks (tests use 0). */
  pollMs?: number
}

interface Device {
  key: string
  profile: MobileProfileId
  name: string
  port: number
  rootDir: string
  stateDir: string
  phase: MobilePhase
  error: { code: MobileErrorCode; message: string } | null
  startedAt: number
  lastActive: number
  slotId: string | null
  slotRenewedAt: number
  /** The secret of the screen stream (written to the entry folder, read by the container; never in labels or argv). */
  token: string
  /** The container is known to be removed (a failed device keeps counting against the cap until it is). */
  containerGone: boolean
  rotated: boolean
  packageId: string | null
  refs: Map<string, UiElement>
  adb: Adb
  watching: boolean
}

const GiB = 1024 ** 3
export const BOOT_DEADLINE_MS = 330_000
const SLOT_WAIT_MS = 20_000
const SLOT_RENEW_MS = 10 * 60_000
/** How long a place in the heavy-job queue waits for the next start call: after that it is given up, granted or not. */
export const QUEUED_KEEP_MS = 5 * 60_000
/** Models take ports from the top of the range, agents from the bottom: devices live in a band of their own. */
const BAND_BELOW_TOP = 199
/** Lock name for the start path that decides caps, ports and containers (project keys never contain a NUL). */
const ALLOC_LOCK = "\0alloc"

export interface MobileConfig {
  image: string
  sdkDir: string
  sysImageDir: string
  maxDevices: number
  idleMs: number
  lifetimeMs: number
  /** Container user; empty = decided by the daemon check (root of a rootless daemon is the unprivileged `gora`). */
  user: string
  /** Tests only: let the device run on a root daemon (needs an explicit non-root `user`). */
  allowRootDaemon: boolean
  /** The writable state folder of a project above this size loses its AVD when the device stops. */
  stateMaxBytes: number
  groupAdd: string[]
  cgroupCpu: boolean
  ramMarginBytes: number
  disabled: boolean
}

export function mobileConfig(env: NodeJS.ProcessEnv): MobileConfig {
  const sdkDir = (env.GORA_MOBILE_SDK_DIR || "/opt/gora/android/sdk").replace(/\/+$/, "")
  const int = (value: string | undefined, fallback: number, min: number, max: number) => {
    const n = Number(value)
    return Number.isFinite(n) && value !== undefined && value !== "" ? Math.max(min, Math.min(max, Math.round(n))) : fallback
  }
  return {
    image: env.GORA_MOBILE_IMAGE || "gora-android-ui35:20261017",
    sdkDir,
    sysImageDir: (env.GORA_MOBILE_SYSIMG_DIR || join(dirname(sdkDir), "sysimg/x86_64")).replace(/\/+$/, ""),
    maxDevices: int(env.GORA_MOBILE_MAX_DEVICES, MOBILE_MAX_DEVICES_DEFAULT, 1, 8),
    idleMs: int(env.GORA_MOBILE_IDLE_MINUTES, MOBILE_IDLE_DEFAULT_MINUTES, 1, 240) * 60_000,
    lifetimeMs: int(env.GORA_MOBILE_MAX_LIFETIME_MINUTES, MOBILE_MAX_LIFETIME_MINUTES, 10, 600) * 60_000,
    user: env.GORA_MOBILE_USER || "",
    allowRootDaemon: env.GORA_MOBILE_ALLOW_ROOT_DAEMON === "1",
    stateMaxBytes: int(env.GORA_MOBILE_STATE_MAX_GB, 6, 1, 64) * GiB,
    groupAdd: (env.GORA_MOBILE_GROUP_ADD || "").split(",").map((s) => s.trim()).filter((s) => /^[\w-]+$/.test(s)),
    cgroupCpu: env.GORA_MOBILE_CGROUP_CPU === "1",
    ramMarginBytes: int(env.GORA_MOBILE_MIN_FREE_GB, 8, 0, 128) * GiB,
    disabled: env.GORA_MOBILE_DISABLED === "1",
  }
}

/** The project's folder name: readable part plus a hash of the whole key, so two keys that sanitise alike never share a folder. */
const folderFor = (key: string) => `${key.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60) || "project"}-${createHash("sha256").update(key).digest("hex").slice(0, 10)}`

/** Bytes under a folder, stopping once it passes `limit` (bounded walk). */
async function folderBytes(dir: string, limit: number): Promise<number> {
  let total = 0
  const walk = async (path: string): Promise<void> => {
    if (total > limit) return
    let entries
    try { entries = await readdir(path, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = join(path, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) total += (await stat(full).catch(() => null))?.size ?? 0
      if (total > limit) return
    }
  }
  await walk(dir)
  return total
}

/** What a failed `docker run` means for the owner. */
export function classifyRunFailure(message: string): MobileErrorCode {
  if (/kvm/i.test(message) && /(permission|denied|no such|not found|cannot|stat|device)/i.test(message)) return "NO_KVM"
  if (/no such image|pull access denied|unable to find image/i.test(message)) return "NOT_INSTALLED"
  if (/port is already allocated|address already in use/i.test(message)) return "FAILED"
  return "FAILED"
}

export function createMobileService(deps: MobileServiceDeps) {
  const config = mobileConfig(deps.env)
  const docker: DockerClient = createDockerClient(deps.exec)
  const devices = new Map<string, Device>()
  const locks = new Map<string, Promise<unknown>>()
  const stoppedAuto = new Map<string, "idle" | "lifetime">()
  /** Starts that answered QUEUED: their ticket can be granted to nobody and hold memory for its whole lease. */
  const queued = new Map<string, { slotId: string; at: number }>()
  const pollMs = deps.pollMs ?? 3000

  function serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const result = (locks.get(key) ?? Promise.resolve()).then(run, run)
    const tail = result.catch(() => undefined)
    locks.set(key, tail)
    void tail.then(() => { if (locks.get(key) === tail) locks.delete(key) })
    return result
  }

  /** Devices holding a container: a failed one counts until its container is gone. */
  const running = () => [...devices.values()].filter((d) => d.phase !== "failed" || !d.containerGone).length

  function view(device: Device | undefined, key: string, extra: Partial<MobileDeviceStatus> = {}): MobileDeviceStatus {
    const now = deps.now()
    return {
      phase: device?.phase ?? "off",
      profile: device?.profile ?? "phone",
      rotated: device?.rotated ?? false,
      port: device && device.phase !== "failed" ? device.port : null,
      error: device?.error ?? null,
      packageId: device?.packageId ?? null,
      queuePosition: null,
      idleMinutes: device && device.phase === "ready" ? Math.max(0, Math.ceil((Math.min(device.lastActive + config.idleMs, device.startedAt + config.lifetimeMs) - now) / 60_000)) : null,
      streamToken: device && device.phase !== "failed" ? device.token : null,
      uptimeSeconds: device ? Math.round((now - device.startedAt) / 1000) : null,
      stoppedBecause: !device ? stoppedAuto.get(key) ?? null : null,
      limits: { maxDevices: config.maxDevices, running: running() },
      ...extra,
    }
  }

  async function readStatusFile(device: Device): Promise<{ state?: string; code?: string; message?: string } | null> {
    try {
      return JSON.parse(await readFile(join(device.stateDir, "status.json"), "utf8"))
    } catch {
      return null
    }
  }

  function releaseSlot(device: Device): void {
    if (device.slotId) { try { deps.slots.release(device.slotId) } catch { /* best effort */ } device.slotId = null }
  }

  /** A failed device keeps no container: it would hold 6 GB with no slot and no cap accounting. */
  function fail(device: Device, code: MobileErrorCode, message?: string): void {
    device.phase = "failed"
    device.error = { code, message: message ?? MOBILE_ERROR_HINTS[code] }
    releaseSlot(device)
    void reapContainer(device)
  }

  async function reapContainer(device: Device): Promise<void> {
    // A newer device of the same project owns the container name by now.
    if (devices.get(device.key) !== device) return
    try {
      await docker.rm(device.name)
      device.containerGone = true
      await trimState(device)
    } catch { /* the next tick retries */ }
  }

  /** Throws away what only the stopped device needed; an oversized state folder loses its AVD (the next start makes a new one). */
  async function trimState(device: Pick<Device, "stateDir">): Promise<void> {
    try {
      await rm(join(device.stateDir, "inbox"), { recursive: true, force: true })
      await rm(join(device.stateDir, "logs"), { recursive: true, force: true })
      for (const name of await readdir(device.stateDir).catch(() => [] as string[])) if (/^shot-.*\.png$/.test(name)) await rm(join(device.stateDir, name), { force: true })
      if ((await folderBytes(device.stateDir, config.stateMaxBytes)) > config.stateMaxBytes) {
        await rm(join(device.stateDir, "avd"), { recursive: true, force: true })
        await rm(join(device.stateDir, "android-user"), { recursive: true, force: true })
      }
    } catch { /* best effort */ }
  }

  /** Watches the boot in the background: status.json is written by the container, so no exec is needed until it says ready. */
  async function watchBoot(device: Device): Promise<void> {
    if (device.watching) return
    device.watching = true
    const deadline = deps.now() + BOOT_DEADLINE_MS
    try {
      while (devices.get(device.key) === device && device.phase !== "ready" && device.phase !== "failed") {
        const file = await readStatusFile(device)
        if (file?.state === "failed") {
          const code: MobileErrorCode = file.code === "NO_KVM" ? "NO_KVM" : "BOOT_FAILED"
          fail(device, code, code === "NO_KVM" ? undefined : `${MOBILE_ERROR_HINTS.BOOT_FAILED} (${(file.message || file.code || "").slice(0, 160)})`)
          break
        }
        if (file?.state === "booting") device.phase = "booting"
        if (file?.state === "ready" && (await device.adb.bootCompleted())) { device.phase = "ready"; device.lastActive = deps.now(); break }
        if ((await docker.state(device.name)) !== "running") {
          fail(device, "BOOT_FAILED", `${MOBILE_ERROR_HINTS.BOOT_FAILED} ${(await docker.logs(device.name, 6)).slice(-300)}`.trim())
          break
        }
        if (deps.now() > deadline) { fail(device, "BOOT_FAILED", `${MOBILE_ERROR_HINTS.BOOT_FAILED} (timeout)`); break }
        await deps.sleep(pollMs)
      }
    } finally {
      device.watching = false
    }
  }

  async function removeContainer(device: Device): Promise<void> {
    await docker.rm(device.name).catch(() => undefined)
  }

  async function stopDevice(key: string, reason: "owner" | "idle" | "lifetime"): Promise<void> {
    const device = devices.get(key)
    if (!device) return
    devices.delete(key)
    if (reason !== "owner") stoppedAuto.set(key, reason)
    await docker.stop(device.name).catch(() => undefined)
    await removeContainer(device)
    device.containerGone = true
    releaseSlot(device)
    await trimState(device)
  }

  /** The emulator runs only in a rootless daemon, where container root is the unprivileged `gora` of the host. */
  async function daemonUser(): Promise<string> {
    let rootless = false
    try {
      rootless = /name=rootless/.test((await deps.exec(["info", "--format", "{{json .SecurityOptions}}"], { timeoutMs: 15_000 })).stdout)
    } catch {
      throw new MobileError("NO_DOCKER")
    }
    if (rootless) {
      return config.user || "0:0"
    }
    if (config.allowRootDaemon && config.user && config.user !== "0:0" && !config.user.startsWith("0:")) return config.user
    throw new MobileError("NO_DOCKER", "The agent Docker is not a rootless daemon, so the phone emulator is not started (it would run as root on the host).")
  }

  /** One bridge for all devices where they cannot reach each other. Created on first use. */
  async function ensureNetwork(): Promise<void> {
    try { await deps.exec(["network", "inspect", NETWORK_NAME], { timeoutMs: 15_000 }); return } catch { /* create it */ }
    try {
      await deps.exec(["network", "create", "--driver", "bridge", "--opt", "com.docker.network.bridge.enable_icc=false", NETWORK_NAME], { timeoutMs: 30_000 })
    } catch (error) {
      if (!/already exists/i.test(String((error as Error)?.message))) throw new MobileError("FAILED", `${MOBILE_ERROR_HINTS.FAILED} network: ${String((error as Error)?.message).slice(0, 160)}`)
    }
  }

  async function preflight(): Promise<{ range: PortRange; address: string; user: string; sdkDir: string; sysImageDir: string }> {
    if (config.disabled || !isAgentDockerEnabled(deps.env) || !deps.env.GORA_AGENT_DOCKER_ADDR?.trim()) throw new MobileError("NO_DOCKER")
    const range = parsePortRange(deps.env.GORA_AGENT_DOCKER_PORTS)
    if (!range) throw new MobileError("NO_DOCKER")
    // The SDK pieces: the owner's own folder, the one «Эмулятор телефона» installed into the Gora profile, or an older toolchain folder.
    const layout = await resolveSdkLayout(deps.env, deps.profileDir, deps.pathExists)
    const sdkDir = deps.env.GORA_MOBILE_SDK_DIR ? config.sdkDir : layout.sdkDir
    const sysImageDir = deps.env.GORA_MOBILE_SYSIMG_DIR ? config.sysImageDir : layout.sysImageDir
    if (!(await deps.pathExists(sdkDir + "/emulator")) || !(await deps.pathExists(sdkDir + "/platform-tools")) || !(await deps.pathExists(sysImageDir))) throw new MobileError("NOT_INSTALLED")
    const user = await daemonUser()
    if (!(await docker.imageExists(config.image))) throw new MobileError("NOT_INSTALLED")
    await ensureNetwork()
    return { range, address: deps.env.GORA_AGENT_DOCKER_ADDR!.trim(), user, sdkDir, sysImageDir }
  }

  async function start(key: string, options: { profile?: string } = {}): Promise<MobileDeviceStatus> {
    return serial(key, async () => {
      const profile: MobileProfileId = isMobileProfileId(options.profile) ? options.profile : "phone"
      const existing = devices.get(key)
      if (existing && existing.phase !== "failed" && existing.profile === profile) { touch(key); return view(existing, key) }
      if (existing) await stopDevice(key, "owner")
      stoppedAuto.delete(key)
      const { range, address, user, sdkDir, sysImageDir } = await preflight()
      // The caps, the port and the container are decided under one service-wide lock: two projects starting at once cannot both
      // pass the same cap, pick the same port or both squeeze past the memory check.
      return serial(ALLOC_LOCK, async () => {
        if (running() >= config.maxDevices) throw new MobileError("DEVICE_CAP", `${MOBILE_ERROR_HINTS.DEVICE_CAP} (limit ${config.maxDevices})`)
        if ((await deps.ramAvailable()) - MOBILE_MEMORY_BYTES < config.ramMarginBytes) throw new MobileError("NO_RAM")

        // The heavy-job queue: one slot for the device's whole life; a waiting place is kept for the next start call.
        const owner = `mobile:${key}`
        queued.delete(key)
        let slot = deps.slots.acquire(owner, "mobile-preview", Math.round(MOBILE_MEMORY_BYTES / 1024 ** 2))
        const until = deps.now() + SLOT_WAIT_MS
        while (!slot.granted && deps.now() < until) {
          await deps.sleep(Math.min(2000, pollMs || 1))
          slot = deps.slots.poll(slot.id) ?? deps.slots.acquire(owner, "mobile-preview", Math.round(MOBILE_MEMORY_BYTES / 1024 ** 2))
        }
        if (!slot.granted) {
          queued.set(key, { slotId: slot.id, at: deps.now() })
          throw new MobileError("QUEUED", `${MOBILE_ERROR_HINTS.QUEUED} Position ${slot.position ?? "?"}.`, { position: slot.position })
        }

        const rootDir = join(deps.profileDir, "mobile-preview", folderFor(key))
        const stateDir = join(rootDir, "state")
        const entryDir = join(rootDir, "gm")
        try {
          await mkdir(stateDir, { recursive: true, mode: 0o750 })
          await mkdir(entryDir, { recursive: true, mode: 0o750 })
          await rm(join(stateDir, "status.json"), { force: true })
          await trimState({ stateDir })
          await deps.writeEntryFiles(entryDir)
          const token = randomBytes(24).toString("hex")
          await writeFile(join(entryDir, "token"), token, { mode: 0o644 })
          const taken = new Set([...portsInDockerPs(await docker.portLines()), ...[...devices.values()].map((d) => d.port)])
          const band: PortRange = { first: Math.max(range.first, range.last - BAND_BELOW_TOP), last: Math.max(range.first, range.last - 100) }
          const port = (await allocatePort(band, taken)) ?? (await allocatePort(range, taken))
          if (!port) throw new MobileError("FAILED", "No free port in the agent Docker range")
          const run = buildMobileRun({
            projectKey: key, profileId: profile, image: config.image, memoryBytes: MOBILE_MEMORY_BYTES, cpus: 2, cgroupCpu: config.cgroupCpu,
            bindAddress: address, port, stateDir, entryDir, sdkDir, sysImageDir, user,
            groupAdd: config.groupAdd, maxSeconds: 14_400,
          })
          await docker.rm(run.name)
          try {
            await docker.run(run.args)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await docker.rm(run.name)
            throw new MobileError(classifyRunFailure(message), classifyRunFailure(message) === "FAILED" ? `${MOBILE_ERROR_HINTS.FAILED} ${message.slice(0, 200)}` : undefined)
          }
          const now = deps.now()
          const device: Device = {
            key, profile, name: run.name, port, rootDir, stateDir, phase: "starting", error: null, startedAt: now, lastActive: now,
            slotId: slot.id, slotRenewedAt: now, token, containerGone: false, rotated: false, packageId: null, refs: new Map(), adb: createAdb(deps.exec, run.name, { sleep: deps.sleep }), watching: false,
          }
          devices.set(key, device)
          void watchBoot(device)
          return view(device, key)
        } catch (error) {
          try { deps.slots.release(slot.id) } catch { /* best effort */ }
          throw error
        }
      })
    })
  }

  /** Waits until the device is ready or failed, up to `ms`; returns its status either way. */
  async function waitReady(key: string, ms: number): Promise<MobileDeviceStatus> {
    const until = deps.now() + ms
    while (deps.now() < until) {
      const device = devices.get(key)
      if (!device || device.phase === "ready" || device.phase === "failed") break
      await deps.sleep(Math.max(pollMs, 1))
    }
    return status(key)
  }

  function touch(key: string): void {
    const device = devices.get(key)
    if (!device) return
    const now = deps.now()
    device.lastActive = now
    if (device.slotId && now - device.slotRenewedAt > SLOT_RENEW_MS) {
      device.slotRenewedAt = now
      try { deps.slots.renew(device.slotId) } catch { /* best effort */ }
    }
  }

  function status(key: string): MobileDeviceStatus {
    const device = devices.get(key)
    return view(device, key)
  }

  /** The panel asks while it is on screen: that counts as use, so a watched device is never stopped as idle. */
  function viewing(key: string): MobileDeviceStatus {
    touch(key)
    return status(key)
  }

  async function stop(key: string): Promise<MobileDeviceStatus> {
    return serial(key, async () => {
      await stopDevice(key, "owner")
      stoppedAuto.delete(key)
      return view(undefined, key)
    })
  }

  /** Stops devices nobody used for the idle time, ones past their lifetime and ones whose container died; retries removing failed ones. */
  async function tick(): Promise<string[]> {
    const stopped: string[] = []
    for (const [key, place] of [...queued]) {
      if (deps.now() - place.at <= QUEUED_KEEP_MS) continue
      queued.delete(key)
      try { deps.slots.release(place.slotId) } catch { /* best effort */ }
    }
    for (const device of [...devices.values()]) {
      if (device.phase === "failed") { if (!device.containerGone) await reapContainer(device); continue }
      const now = deps.now()
      if (now - device.startedAt > config.lifetimeMs) { await serial(device.key, () => stopDevice(device.key, "lifetime")); stopped.push(device.key); continue }
      if (now - device.lastActive > config.idleMs) { await serial(device.key, () => stopDevice(device.key, "idle")); stopped.push(device.key); continue }
      if (device.phase === "ready" && (await docker.state(device.name)) !== "running") fail(device, "FAILED", "The emulator stopped unexpectedly")
    }
    return stopped
  }

  /** After a server restart: containers still running from before are taken over, so their idle timer and slot counting work again. */
  async function adopt(): Promise<number> {
    let count = 0
    let rows: Array<{ name: string; id: string }> = []
    try { rows = await docker.containersWithLabel(LABEL_PROJECT) } catch { return 0 }
    for (const row of rows) {
      try {
        const { stdout } = await deps.exec(["inspect", "--format", `{{json .Config.Labels}}|{{.State.Running}}`, row.name], { timeoutMs: 15_000 })
        const [labelsJson, runningText] = stdout.trim().split("|")
        const labels = JSON.parse(labelsJson || "{}") as Record<string, string>
        const key = labels[LABEL_PROJECT]
        const port = Number(labels[LABEL_PORT])
        const profile = labels[LABEL_PROFILE]
        if (!key || !Number.isInteger(port) || devices.has(key) || containerNameFor(key) !== row.name) continue
        if (runningText !== "true" || !isMobileProfileId(profile)) { await docker.rm(row.name); continue }
        const rootDir = join(deps.profileDir, "mobile-preview", folderFor(key))
        const token = (await readFile(join(rootDir, "gm", "token"), "utf8").catch(() => "")).trim()
        const now = deps.now()
        const slot = token ? deps.slots.acquire(`mobile:${key}`, "mobile-preview", Math.round(MOBILE_MEMORY_BYTES / 1024 ** 2)) : null
        // A device with no stream secret, or one the heavy-job queue does not grant a place, is not kept: it would run unaccounted.
        if (!slot || !slot.granted) {
          if (slot) { try { deps.slots.release(slot.id) } catch { /* best effort */ } }
          await docker.stop(row.name).catch(() => undefined)
          await docker.rm(row.name)
          continue
        }
        devices.set(key, {
          key, profile, name: row.name, port, rootDir, stateDir: join(rootDir, "state"), phase: "booting", error: null, startedAt: now, lastActive: now,
          slotId: slot.id, slotRenewedAt: now, token, containerGone: false, rotated: false, packageId: null, refs: new Map(), adb: createAdb(deps.exec, row.name, { sleep: deps.sleep }), watching: false,
        })
        void watchBoot(devices.get(key)!)
        count += 1
      } catch { /* a container we cannot read is left alone */ }
    }
    return count
  }

  // ---- device control -------------------------------------------------------------------------------------------

  function ready(key: string): Device {
    const device = devices.get(key)
    if (!device) throw new MobileError("NOT_RUNNING")
    if (device.phase === "failed") throw new MobileError(device.error?.code ?? "FAILED", device.error?.message)
    if (device.phase !== "ready") throw new MobileError("NOT_READY")
    touch(key)
    return device
  }

  async function guarded<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof AdbError) throw new MobileError(error.code, error.message)
      if (error instanceof ApkError) throw new MobileError(error.code, error.message)
      throw error
    }
  }

  return {
    config,
    start, stop, status, viewing, touch, tick, adopt, waitReady,
    key: (key: string, name: MobileKey) => guarded(() => ready(key).adb.key(name)),
    async tap(key: string, target: { x?: number; y?: number; ref?: string }) {
      const device = ready(key)
      let point = target.x !== undefined && target.y !== undefined ? { x: target.x, y: target.y } : null
      if (!point && target.ref) {
        const element = device.refs.get(target.ref)
        if (!element) throw new MobileError("BAD_INPUT", "Unknown ref: call mobile_snapshot again (refs are valid until the screen changes).")
        point = { x: element.x, y: element.y }
      }
      if (!point) throw new MobileError("BAD_INPUT", "Give a ref or x and y.")
      await guarded(() => device.adb.tap(point!.x, point!.y))
      return point
    },
    async swipe(key: string, from: { x: number; y: number }, to: { x: number; y: number }, ms = 300) {
      await guarded(() => ready(key).adb.swipe(from.x, from.y, to.x, to.y, ms))
    },
    text: (key: string, text: string) => guarded(() => ready(key).adb.text(text)),
    openUrl: (key: string, url: string) => guarded(() => ready(key).adb.openUrl(url)),
    async rotate(key: string, landscape?: boolean) {
      const device = ready(key)
      const wanted = landscape ?? !device.rotated
      // What the screen really did: an app that locks its orientation stays as it is.
      device.rotated = await guarded(() => device.adb.rotate(wanted))
      device.refs.clear()
      return device.rotated
    },
    /** `root`: the folder the APK may come from (the project, or the chat's own copy of it). */
    async install(key: string, root: string, requested?: string, options: { launch?: boolean } = {}) {
      const device = ready(key)
      const apk = await guarded(() => prepareApk(root, requested, join(device.stateDir, "inbox")))
      const packageId = await guarded(() => device.adb.install(apk.containerPath))
      device.packageId = packageId
      if (packageId && options.launch !== false) await device.adb.launch(packageId).catch(() => undefined)
      device.refs.clear()
      return { apk: apk.name, size: apk.size, packageId, launched: Boolean(packageId) && options.launch !== false }
    },
    async launch(key: string, packageId?: string) {
      const device = ready(key)
      const id = packageId ?? device.packageId
      if (!id) throw new MobileError("BAD_INPUT", "No app is installed yet; install an APK first.")
      await guarded(() => device.adb.launch(id))
      return id
    },
    async screenshot(key: string): Promise<{ hostPath: string; width: number | null; height: number | null }> {
      const device = ready(key)
      const file = `shot-${deps.now()}-${randomBytes(4).toString("hex")}.png`
      await guarded(() => device.adb.screenshot(`/state/${file}`))
      const size = await device.adb.screenSize().catch(() => null)
      return { hostPath: join(device.stateDir, file), width: size?.width ?? null, height: size?.height ?? null }
    },
    async snapshot(key: string): Promise<string[]> {
      const device = ready(key)
      const elements = parseUiDump(await guarded(() => device.adb.uiDump()))
      device.refs = new Map(elements.map((el) => [el.ref, el]))
      return elements.map(describeElement)
    },
    logcat: (key: string, lines: number, options?: { packageId?: string; filter?: string }) => guarded(() => ready(key).adb.logcat(lines, { packageId: options?.packageId ?? devices.get(key)?.packageId ?? undefined, filter: options?.filter })),
    /** Where an apk of this project may come from (the panel's «установить» menu). */
    async apks(projectPath: string): Promise<ApkCandidate[]> { return listApks(projectPath) },
    /** Screen size in pixels as the owner sees it now (rotation swaps the sides). */
    screenSize(key: string): { width: number; height: number } {
      const device = ready(key)
      const { width, height } = MOBILE_PROFILES[device.profile]
      return device.rotated ? { width: height, height: width } : { width, height }
    },
    /** Devices that exist now (the emulator settings page refuses a removal while any runs). */
    runningCount: () => running(),
    /** Test and shutdown helper: forget everything and remove the containers. */
    async stopAll(): Promise<void> { for (const key of [...devices.keys()]) await stop(key) },
  }
}

export type MobileService = ReturnType<typeof createMobileService>

export const defaultRamAvailable = async (): Promise<number> => {
  try {
    const kb = Number(/^MemAvailable:\s+(\d+) kB/m.exec(await readFile("/proc/meminfo", "utf8"))?.[1])
    if (kb > 0) return kb * 1024
  } catch { /* not Linux */ }
  return freemem()
}

export async function defaultWriteEntryFiles(dir: string, files: { entry: string; page: string }): Promise<void> {
  await writeFile(join(dir, "entry.py"), files.entry, { mode: 0o644 })
  await writeFile(join(dir, "index.html"), files.page, { mode: 0o644 })
}

