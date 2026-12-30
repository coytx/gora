/**
 * Which server ports the preview may open (the owner's rule: «только порты
 * проекта»).
 *
 * A port is a project port when either
 *  - it is detected: a process listening on it runs inside a project folder or
 *    one of its chats' worktrees (its own working directory, or the nearest
 *    ancestor's, so `npm --prefix` and wrappers count). Inside the server's
 *    container every such process was started from a Gora terminal or an agent
 *    run; a dev server the agent backgrounded keeps its working directory even
 *    after it is re-parented to the container's init; or
 *  - a container whose compose folder or mounted folder lies in one of those
 *    folders publishes it in the agents' Docker range (`docker-ports.ts`); or
 *  - the owner added it to the project's «порты превью» by hand.
 *
 * Never a project port, whatever the list says:
 *  - ports below 1024 and the reserved ones (Gora's own 4820, SSH, the database
 *    and model services, LiteLLM and the other containers' published ports);
 *  - any port the Gora server process itself listens on (its tRPC/HTTP port and
 *    internal listeners), and ports held by its direct children (agent CLIs
 *    such as Claude Code or Kimi, terminal shells): the dev server is what they
 *    start, not what they are.
 *
 * Upstream connections go to this machine's loopback, so services of other
 * containers are out of reach even without the reserved list. One exception,
 * only when GORA_AGENT_DOCKER_ADDR and GORA_AGENT_DOCKER_PORTS are set: a port
 * of that range that nothing listens on locally is an app an agent runs in
 * Docker, published on that address (see `agentDockerPreviewFromEnv`).
 */
import { realpathSync } from "node:fs"
import { isIP } from "node:net"
import { sep } from "node:path"
import { PREVIEW_MAX_PORT, PREVIEW_MIN_PORT } from "../../../shared/preview-proxy"
import type { PublishedPort } from "./docker-ports"
import type { ListeningSocket, PortScan, ScannedProcess } from "./port-scan"

/** Reserved whatever the project says. 8000/8080 stay open: they are common dev ports and the model containers' 8080 is in their own network namespace. */
export const RESERVED_PREVIEW_PORTS: readonly number[] = [
  4820, // Gora server
  2019, // Caddy admin
  4000, // LiteLLM
  5432, 3306, 6379, 27017, 9200, // databases
  11434, // Ollama
  8095, 8096, 8097, // local model containers
  8123, 8125, 8420, 8424, 8790, // speech, memory and other sidecars on the host
]

export interface PreviewProjectRoot {
  projectId: string
  path: string
  /** Set for a chat's own worktree (a task's copy of the project); absent for the project folder. */
  chatId?: string
  /** The chat's human title (what the owner sees in the list). */
  chatName?: string | null
  createdAt?: number
}

/** Whose process a detected port is: the project's main folder, or a task (chat) working in its own copy. */
export interface PortOwner {
  kind: "main" | "chat"
  chatId?: string
  title?: string | null
  createdAt?: number
}

/** `web`: a page to open; `api`: a backend/service the pages talk to (nothing to preview); `unknown`: cannot tell, treated as a page. */
export type PortRole = "web" | "api" | "unknown"

const WEB_TOOLS = /\b(vite|next|nuxt|astro|webpack-dev-server|webpack|parcel|react-scripts|svelte-kit|sveltekit|remix|gatsby|ng|vue-cli-service|storybook|http\.server|live-server|serve)\b/i
const API_TOOLS = /\b(nodemon|ts-node|tsx|uvicorn|gunicorn|fastapi|flask|django|manage\.py|nest|hono|express|fastify|rails|puma|artisan|php-fpm|dotnet|java|go|api)\b/i
const WEB_DIRS = new Set(["web", "www", "frontend", "front", "client", "site", "website", "ui", "app", "storefront", "admin", "landing", "public"])
const API_DIRS = new Set(["api", "backend", "back", "server", "service", "services", "worker", "gateway"])

/**
 * What a listening process is, from its program and where it runs (`apps/web` is a page, `apps/api` a backend): the
 * dev-server tools name a page, the folder names settle the rest. Unknown stays a page (nothing is hidden by a guess).
 */
export function classifyPort(cwd: string | null, label: string, rootPath: string | null): PortRole {
  if (WEB_TOOLS.test(label)) return "web"
  const inside = cwd && rootPath && within(cwd, rootPath) ? cwd.slice(rootPath.length) : (cwd ?? "")
  const parts = inside.split(sep).filter(Boolean).map((part) => part.toLowerCase())
  for (let i = parts.length - 1; i >= 0; i--) {
    if (API_DIRS.has(parts[i]!)) return "api"
    if (WEB_DIRS.has(parts[i]!)) return "web"
  }
  if (API_TOOLS.test(label)) return "api"
  return "unknown"
}

export interface ManualPortsStore {
  read(): Record<string, number[]>
  write(value: Record<string, number[]>): void
}

/** Where agents' Docker containers publish their ports: reachable at `host`, ports `min`..`max`. */
export interface AgentDockerPreview {
  host: string
  min: number
  max: number
}

/**
 * The address must be a plain unicast IPv4 one (Docker's bridge gateway): never loopback, unspecified, link-local
 * (cloud metadata), multicast or reserved, and no IPv6 literal (the proxy and the bridge compare it as written).
 */
export function isUsableDockerHost(host: string): boolean {
  if (isIP(host) !== 4) return false
  const [a, b] = host.split(".").map(Number)
  if (a === 0 || a === 127 || a >= 224) return false
  if (a === 169 && b === 254) return false
  return true
}

/**
 * `GORA_AGENT_DOCKER_ADDR=172.21.0.1` plus `GORA_AGENT_DOCKER_PORTS=20000-20999` (or one port). Anything malformed,
 * below 1024 or above 65535, or a missing half, switches the feature off.
 */
export function agentDockerPreviewFromEnv(env: { GORA_AGENT_DOCKER_ADDR?: string; GORA_AGENT_DOCKER_PORTS?: string }): AgentDockerPreview | null {
  const host = (env.GORA_AGENT_DOCKER_ADDR ?? "").trim()
  const match = /^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/.exec((env.GORA_AGENT_DOCKER_PORTS ?? "").trim())
  if (!host || !isUsableDockerHost(host) || !match) return null
  const min = Number(match[1])
  const max = match[2] === undefined ? min : Number(match[2])
  if (min < PREVIEW_MIN_PORT || max > PREVIEW_MAX_PORT || min > max) return null
  return { host, min, max }
}

export interface PreviewPortsDeps {
  /** Containers of agents published on another address: ports of this range that nothing listens on locally go there. */
  agentDocker?: AgentDockerPreview | null
  /** What running containers publish; asked only when `agentDocker` is set. */
  published?: () => Promise<PublishedPort[]>
  scan: () => Promise<PortScan>
  /** Project folders and chat worktrees, each with its project. */
  roots: () => PreviewProjectRoot[]
  manual: ManualPortsStore
  /** The Gora server's pid: its own ports and its direct children's are never previewable. */
  selfPid: number
  /** Extra reserved ports (the server's `--listen` port, GORA_PREVIEW_RESERVED_PORTS). */
  reservedPorts?: Iterable<number>
  /**
   * Root pids of the previews Gora itself started (the preview runner): direct children of the server like an
   * agent's shell, but what they run IS the project's dev server, so they are not treated as Gora's own sockets.
   */
  trustedPids?: () => Iterable<number>
  /** How long a scan is reused (default 1.5 s). */
  cacheMs?: number
  now?: () => number
}

export interface DetectedPort {
  port: number
  projectId: string
  pid: number
  label: string
  owner: PortOwner
  role: PortRole
  /** Where the preview connects: 127.0.0.1 for IPv4/dual-stack listeners, ::1 for IPv6-only ones. */
  host: string
}

export interface PreviewPortEntry {
  port: number
  detected: boolean
  manual: boolean
  listening: boolean
  label: string | null
  /** Whose server it is (absent for a port added by hand that nothing runs on). */
  owner?: PortOwner
  role?: PortRole
}

export type PreviewPortDecision =
  /** `projectId`: the project the port belongs to, when known (agent Docker ports and hand-made ones on no project are null). */
  | { allowed: true; host: string; projectId?: string | null }
  | { allowed: false; reason: "reserved" | "not-project" }

export const MAX_MANUAL_PORTS_PER_PROJECT = 20

/** Databases published next to an app: nothing to look at. */
const DATABASE_TARGETS = new Set([5432, 3306, 6379, 27017, 9200])
/** How long the containers' list is reused: every open preview asks for the ports every few seconds. */
const PUBLISHED_CACHE_MS = 3_000
/** A folder that could not be resolved (a removed worktree) is tried again after this long. */
const UNRESOLVED_RETRY_MS = 60_000

const isPortNumber = (port: number) => Number.isInteger(port) && port >= 1 && port <= PREVIEW_MAX_PORT

function connectHost(sockets: ListeningSocket[]): string | null {
  const reachable = sockets.filter((socket) => socket.address !== "other")
  if (reachable.some((socket) => socket.family === 4)) return "127.0.0.1"
  if (reachable.some((socket) => socket.family === 6)) return "::1"
  return null
}

function within(path: string, root: string): boolean {
  if (path === root) return true
  return path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

export class PreviewPorts {
  private readonly deps: PreviewPortsDeps
  private readonly reserved: Set<number>
  private cached: { at: number; scan: PortScan; roots: PreviewProjectRoot[] } | null = null
  private inflight: Promise<{ scan: PortScan; roots: PreviewProjectRoot[] }> | null = null
  private containers: { at: number; ports: Promise<PublishedPort[]> } | null = null
  /**
   * Resolved project folders and worktrees. There is one per chat that ever had a worktree and resolving walks the disk
   * on the main thread, so it is not repeated on every scan. `invalidate()` forgets them.
   */
  private readonly realPaths = new Map<string, { real: string; until: number }>()

  constructor(deps: PreviewPortsDeps) {
    this.deps = deps
    this.reserved = new Set([...RESERVED_PREVIEW_PORTS, ...(deps.reservedPorts ?? [])])
  }

  /** Below 1024 or on the reserved list. */
  isReserved(port: number): boolean {
    return !isPortNumber(port) || port < PREVIEW_MIN_PORT || this.reserved.has(port)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private async snapshot(): Promise<{ scan: PortScan; roots: PreviewProjectRoot[] }> {
    const ttl = this.deps.cacheMs ?? 1_500
    if (this.cached && this.now() - this.cached.at < ttl) return this.cached
    if (this.inflight) return this.inflight
    this.inflight = (async () => {
      const scan = await this.deps.scan()
      const roots = this.deps
        .roots()
        .filter((root) => root.path)
        .flatMap((root) => {
          const real = this.canonical(root.path)
          return real === root.path ? [root] : [root, { projectId: root.projectId, path: real }]
        })
        // Longest root first: a worktree inside another project's folder belongs to its own project.
        .sort((a, b) => b.path.length - a.path.length)
      this.cached = { at: this.now(), scan, roots }
      return this.cached
    })().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  /** Forget the cached scan (tests, and right after the owner changes the list). */
  invalidate(): void {
    this.cached = null
    this.containers = null
    this.realPaths.clear()
  }

  private canonical(path: string): string {
    const known = this.realPaths.get(path)
    if (known && this.now() < known.until) return known.real
    let resolved: { real: string; until: number }
    try {
      resolved = { real: realpathSync(path), until: Number.POSITIVE_INFINITY }
    } catch {
      resolved = { real: path, until: this.now() + UNRESOLVED_RETRY_MS }
    }
    this.realPaths.set(path, resolved)
    return resolved.real
  }

  /** Ports of the agents' Docker range that containers publish and nothing listens on locally, lowest first. */
  private async published(scan: PortScan): Promise<PublishedPort[]> {
    const range = this.deps.agentDocker
    if (!range || !this.deps.published) return []
    if (!this.containers || this.now() - this.containers.at >= PUBLISHED_CACHE_MS) {
      this.containers = { at: this.now(), ports: this.deps.published().catch(() => []) }
    }
    const local = new Set(scan.sockets.map((socket) => socket.port))
    return (await this.containers.ports)
      .filter((entry) => entry.port >= range.min && entry.port <= range.max && !this.isReserved(entry.port) && !local.has(entry.port))
      .sort((a, b) => a.port - b.port)
  }

  async supported(): Promise<boolean> {
    return (await this.snapshot()).scan.supported
  }

  private attribute(pid: number, processes: Map<number, ScannedProcess>, roots: PreviewProjectRoot[]): PreviewProjectRoot | null {
    let current = processes.get(pid)
    for (let depth = 0; current && depth < 32; depth++) {
      if (current.pid === this.deps.selfPid || current.pid <= 1) return null
      if (current.cwd) {
        const root = roots.find((candidate) => within(current!.cwd!, candidate.path))
        if (root) return root
      }
      if (current.ppid === this.deps.selfPid) return null
      current = processes.get(current.ppid)
    }
    return null
  }

  /** Is `pid` the Gora server or one of its direct children (agent CLIs, terminal shells)? */
  private isGoraOwn(pid: number, processes: Map<number, ScannedProcess>): boolean {
    if (pid === this.deps.selfPid) return true
    if (processes.get(pid)?.ppid !== this.deps.selfPid) return false
    // A preview the runner started is the project's dev server, not one of Gora's own processes.
    return !new Set(this.deps.trustedPids?.() ?? []).has(pid)
  }

  /** Ports held by the Gora server itself (never previewable, even when added by hand). */
  private serverPorts(scan: PortScan): Set<number> {
    const ports = new Set<number>()
    for (const socket of scan.sockets) {
      if ((scan.owners.get(socket.inode) ?? []).includes(this.deps.selfPid)) ports.add(socket.port)
    }
    return ports
  }

  /** Every detected project port, lowest port first. */
  async detected(): Promise<DetectedPort[]> {
    const { scan, roots } = await this.snapshot()
    const serverPorts = this.serverPorts(scan)
    const byPort = new Map<number, ListeningSocket[]>()
    for (const socket of scan.sockets) byPort.set(socket.port, [...(byPort.get(socket.port) ?? []), socket])
    const result: DetectedPort[] = []
    for (const [port, sockets] of byPort) {
      if (this.isReserved(port) || serverPorts.has(port)) continue
      const host = connectHost(sockets)
      if (!host) continue
      for (const socket of sockets) {
        const pid = (scan.owners.get(socket.inode) ?? []).find((owner) => !this.isGoraOwn(owner, scan.processes))
        if (pid === undefined) continue
        const root = this.attribute(pid, scan.processes, roots)
        if (!root) continue
        const proc = scan.processes.get(pid)
        const owner: PortOwner = root.chatId
          ? { kind: "chat", chatId: root.chatId, title: root.chatName ?? null, createdAt: root.createdAt }
          : { kind: "main" }
        result.push({ port, projectId: root.projectId, pid, label: proc?.label ?? "", owner, role: classifyPort(proc?.cwd ?? null, proc?.label ?? "", root.path), host })
        break
      }
    }
    return result.sort((a, b) => a.port - b.port)
  }

  manualPorts(projectId: string): number[] {
    const value = this.deps.manual.read()[projectId]
    return Array.isArray(value) ? value.filter((port) => isPortNumber(port)).sort((a, b) => a - b) : []
  }

  /** The project's ports for the preview: detected first, then its containers' ones, then the ones added by hand. */
  async listForProject(projectId: string): Promise<PreviewPortEntry[]> {
    const { scan, roots } = await this.snapshot()
    const detected = (await this.detected()).filter((entry) => entry.projectId === projectId)
    const published = await this.published(scan)
    const listening = new Set([...scan.sockets, ...published].map((entry) => entry.port))
    const manual = this.manualPorts(projectId).filter((port) => !this.isReserved(port))
    const entries: PreviewPortEntry[] = detected.map((entry) => ({
      port: entry.port,
      detected: true,
      manual: manual.includes(entry.port),
      listening: true,
      label: entry.label || null,
      owner: entry.owner,
      role: entry.role,
    }))
    for (const { port, target, label, paths } of published) {
      if (DATABASE_TARGETS.has(target)) continue
      // The first path that lies in a project decides (the compose folder comes before the mounts).
      const root = paths.flatMap((path) => roots.find((candidate) => within(path, candidate.path)) ?? [])[0]
      if (root?.projectId !== projectId) continue
      entries.push({
        port,
        detected: true,
        manual: manual.includes(port),
        listening: true,
        label: label || null,
        ...(root.chatId ? { owner: { kind: "chat" as const, chatId: root.chatId, title: root.chatName ?? null, createdAt: root.createdAt } } : {}),
        role: "unknown",
      })
    }
    for (const port of manual) {
      if (entries.some((entry) => entry.port === port)) continue
      entries.push({ port, detected: false, manual: true, listening: listening.has(port), label: null })
    }
    return entries
  }

  /** May the preview open `port`, and where does it connect? */
  async decide(port: number): Promise<PreviewPortDecision> {
    if (this.isReserved(port)) return { allowed: false, reason: "reserved" }
    const { scan } = await this.snapshot()
    if (this.serverPorts(scan).has(port)) return { allowed: false, reason: "reserved" }
    const detected = (await this.detected()).find((entry) => entry.port === port)
    if (detected) return { allowed: true, host: detected.host, projectId: detected.projectId }
    const remote = this.deps.agentDocker
    if (remote && port >= remote.min && port <= remote.max && !scan.sockets.some((socket) => socket.port === port)) {
      return { allowed: true, host: remote.host, projectId: null }
    }
    const manualOwner = Object.entries(this.deps.manual.read()).find(([, ports]) => Array.isArray(ports) && ports.includes(port))
    const manual = Boolean(manualOwner)
    if (!manual) return { allowed: false, reason: "not-project" }
    // Added by hand: whatever Gora's user runs there now, but never Gora's own children's sockets, nor a socket whose
    // process cannot be read (another user's: a system service of the container).
    const sockets = scan.sockets.filter((socket) => socket.port === port)
    const foreign = sockets.some((socket) => {
      const owners = scan.owners.get(socket.inode) ?? []
      return owners.length === 0 || owners.some((pid) => this.isGoraOwn(pid, scan.processes))
    })
    if (foreign) return { allowed: false, reason: "reserved" }
    return { allowed: true, host: connectHost(sockets) ?? "127.0.0.1", projectId: manualOwner![0] }
  }

  addManual(projectId: string, port: number): number[] {
    if (this.isReserved(port)) throw new PreviewPortReservedError(port)
    const all = this.deps.manual.read()
    const current = this.manualPorts(projectId)
    if (!current.includes(port)) {
      if (current.length >= MAX_MANUAL_PORTS_PER_PROJECT) throw new PreviewPortLimitError()
      all[projectId] = [...current, port].sort((a, b) => a - b)
      this.deps.manual.write(all)
    }
    this.invalidate()
    return this.manualPorts(projectId)
  }

  removeManual(projectId: string, port: number): number[] {
    const all = this.deps.manual.read()
    const next = this.manualPorts(projectId).filter((value) => value !== port)
    if (next.length) all[projectId] = next
    else delete all[projectId]
    this.deps.manual.write(all)
    this.invalidate()
    return next
  }

  /** A deleted project's list goes with it. */
  forgetProject(projectId: string): void {
    const all = this.deps.manual.read()
    if (!(projectId in all)) return
    delete all[projectId]
    this.deps.manual.write(all)
  }
}

export class PreviewPortReservedError extends Error {
  constructor(readonly port: number) {
    super(`port ${port} is reserved`)
  }
}

export class PreviewPortLimitError extends Error {
  constructor() {
    super("too many preview ports")
  }
}

/** `GORA_PREVIEW_RESERVED_PORTS=1234,5678`. */
export function reservedPortsFromEnv(value: string | undefined): number[] {
  return (value ?? "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((port) => isPortNumber(port))
}
