/**
 * «Телефон»: the process-wide mobile preview service, wired to the real Docker, the heavy-job queue and the project database.
 * Created on first use; a timer stops idle devices and `adopt` takes over containers that outlived a server restart.
 */
import { access, mkdir, stat, statfs } from "node:fs/promises"
import { tmpdir, userInfo } from "node:os"
import { join } from "node:path"
import { eq } from "drizzle-orm"
import { chats, getDatabase, projects } from "../db"
import { execDocker } from "../local-models/docker"
import { chatVersionTarget } from "../preview-version"
import { isAgentDockerEnabled } from "../server-runtime/docker-guide"
import { createSlotDeps, enqueue, poll, release, renewLease, snapshot, type SlotDeps, type SlotView } from "../server-resources/slots"
import { ENTRY_PY, EMULATOR_DOCKERFILE, INDEX_HTML } from "./assets"
import { createHash } from "node:crypto"
import { createEmulatorInstaller, type EmulatorInstaller } from "./installer"
import { downloadVerified, extractZip, fetchTextSafe } from "./emulator-files"
import { isAllowedDownloadUrl } from "./emulator-manifest"
import type { KvmState } from "../../../shared/mobile-emulator"
import { defaultRamAvailable, defaultWriteEntryFiles, createMobileService, mobileConfig, type MobileService, type SlotGrant, type SlotPort } from "./service"
import { createMobileToolExecutor, type MobileToolTarget } from "./tools"
import { createFileShotStore } from "../../../server/preview-bridge"
import { looksLikeMobileProject } from "./project-detect"
import { createIosToolExecutor, getIosTransport, iosAvailable } from "./ios"

const grant = (view: SlotView): SlotGrant => ({ granted: view.state === "held", id: view.id, position: view.position })

export function realSlotPort(deps: SlotDeps = createSlotDeps()): SlotPort {
  return {
    // A waiting place (after QUEUED, or from before a restart) may have been granted meanwhile. enqueue() only reuses
    // waiting ones, so take the held slot first: a second 6 GB ticket would queue behind our own.
    acquire: (owner, label, memMb) => {
      const held = snapshot(deps).held.find((slot) => slot.owner === owner && slot.label === label)
      if (!held) return grant(enqueue(deps, { label, owner, memMb }))
      renewLease(deps, held.id)
      return grant(held)
    },
    poll: (id) => { const view = poll(deps, id); return view ? grant(view) : null },
    release: (id) => { release(deps, id) },
    renew: (id) => { renewLease(deps, id) },
  }
}

let instance: MobileService | null = null
let timer: ReturnType<typeof setInterval> | null = null

export function getMobilePreview(): MobileService {
  if (instance) return instance
  instance = createMobileService({
    exec: execDocker,
    env: process.env,
    profileDir: process.env.GORA_PROFILE?.trim() || join(tmpdir(), "gora-profile"),
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ramAvailable: defaultRamAvailable,
    slots: realSlotPort(),
    pathExists: (path) => access(path).then(() => true, () => false),
    writeEntryFiles: (dir) => defaultWriteEntryFiles(dir, { entry: ENTRY_PY, page: INDEX_HTML }),
  })
  if (!mobileConfig(process.env).disabled && isAgentDockerEnabled(process.env)) {
    timer = setInterval(() => void instance?.tick().catch(() => undefined), 30_000)
    timer.unref?.()
    void instance.adopt().catch(() => undefined)
  }
  return instance
}

let installerInstance: EmulatorInstaller | null = null
let kvmCache: { at: number; image: string | null; value: KvmState } | null = null

/** «Эмулятор телефона»: the one-click installer (Settings), wired to the real network, Docker and disk. */
export function getEmulatorInstaller(): EmulatorInstaller {
  if (installerInstance) return installerInstance
  const profileDir = process.env.GORA_PROFILE?.trim() || join(tmpdir(), "gora-profile")
  installerInstance = createEmulatorInstaller({
    env: process.env,
    profileDir,
    exec: execDocker,
    fetchText: (url, signal) => fetchTextSafe(url, signal),
    download: downloadVerified,
    extract: extractZip,
    freeBytes: async (dir) => {
      try { await mkdir(dir, { recursive: true }); const info = await statfs(dir); return Number(info.bavail) * Number(info.bsize) } catch { return null }
    },
    serviceUser: () => { try { return userInfo().username } catch { return "gora" } },
    // The rootless Docker keeps images under its own root (often another disk): ask it, and compare filesystems with the profile.
    dockerRoot: async () => {
      try {
        const dir = (await execDocker(["info", "--format", "{{.DockerRootDir}}"], { timeoutMs: 15_000 })).stdout.trim()
        if (!dir) return null
        await mkdir(profileDir, { recursive: true })
        const [root, profile, info] = await Promise.all([stat(dir), stat(profileDir), statfs(dir)])
        return { free: Number(info.bavail) * Number(info.bsize), sameFilesystem: root.dev === profile.dev }
      } catch { return null }
    },
    devicesRunning: () => getMobilePreview().runningCount(),
    dockerConfigured: () => !mobileConfig(process.env).disabled && isAgentDockerEnabled(process.env) && Boolean(process.env.GORA_AGENT_DOCKER_ADDR?.trim()),
    dockerfile: EMULATOR_DOCKERFILE,
    dockerfileHash: createHash("sha256").update(EMULATOR_DOCKERFILE).digest("hex").slice(0, 16),
    now: Date.now,
    exists: (path) => access(path).then(() => true, () => false),
    // The server's own view of /dev/kvm first; the agent Docker's (the one that matters) through a throwaway container when the image is there.
    kvm: async (image) => {
      if (kvmCache && kvmCache.image === image && Date.now() - kvmCache.at < 60_000) return kvmCache.value
      let value: KvmState = "unknown"
      try { await access("/dev/kvm", 6); value = "ok" } catch { /* the server process may not see the device the Docker does */ }
      if (value !== "ok" && image) {
        try {
          await execDocker(["run", "--rm", "--network", "none", "--cap-drop", "ALL", "--user", "0:0", "--device", "/dev/kvm", "--entrypoint", "sh", image, "-c", "test -r /dev/kvm && test -w /dev/kvm"], { timeoutMs: 30_000 })
          value = "ok"
        } catch (error) {
          value = /permission denied|operation not permitted|no such file|not found|cannot|error gathering device/i.test(String((error as Error)?.message)) || (error as { code?: unknown })?.code === 1 ? "denied" : "unknown"
        }
      }
      kvmCache = { at: Date.now(), image, value }
      return value
    },
  })
  return installerInstance
}

/** Tests: drop the singleton. */
export function resetMobilePreviewForTests(): void {
  if (timer) clearInterval(timer)
  timer = null
  instance = null
  installerInstance = null
  kvmCache = null
}

/** The mobile tools and the guide exist only where the agent Docker does. */
export function mobilePreviewAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return !mobileConfig(env).disabled && isAgentDockerEnabled(env) && Boolean(env.GORA_AGENT_DOCKER_ADDR?.trim())
}

/**
 * Whether this chat's agent gets the mobile_* tools and the guide: the server can run a phone (agent Docker or a paired Mac), the chat
 * has a project, and the project looks like a mobile app or a phone is already running for it (the owner started it from the Phone panel).
 */
export function mobileToolsOfferedForChat(chatId: string | undefined): boolean {
  if (!chatId || (!mobilePreviewAvailable() && !iosAvailable())) return false
  const target = mobileTargetOfChat(chatId)
  if (!target) return false
  if (looksLikeMobileProject(target.root)) return true
  const phase = instance?.status(target.key).phase
  return phase !== undefined && phase !== "off" && phase !== "failed"
}

/** The iOS half needs a paired Mac, not the agent Docker: the tools exist when either is there. */
export { iosAvailable } from "./ios"

/** The project of a chat: its device key and where its APKs live. */
export function mobileTargetOfChat(chatId: string): MobileToolTarget | null {
  try {
    const version = chatVersionTarget(chatId)
    if (version) return { key: version.projectId, root: version.worktreePath ?? version.projectPath }
    const row = getDatabase().select({ projectId: chats.projectId }).from(chats).where(eq(chats.id, chatId)).get()
    const project = row ? getDatabase().select({ id: projects.id, path: projects.path }).from(projects).where(eq(projects.id, row.projectId)).get() : undefined
    return project ? { key: project.id, root: project.path } : null
  } catch {
    return null
  }
}

let executor: ReturnType<typeof createMobileToolExecutor> | null = null
let iosExecutor: ReturnType<typeof createIosToolExecutor> | null = null
const shots = createFileShotStore()

export const executeMobileTool: ReturnType<typeof createMobileToolExecutor> = (name, raw, context) => {
  executor ??= createMobileToolExecutor({ service: getMobilePreview(), targetOf: mobileTargetOfChat, saveShot: (chatId, bytes, ext) => shots.save(chatId, bytes, ext), ios: (name, input, ctx, target) => (iosExecutor ??= createIosToolExecutor({ transport: getIosTransport, saveShot: (chatId, bytes, ext) => shots.save(chatId, bytes, ext) }))(name, input, ctx, target) })
  return executor(name, raw, context)
}
