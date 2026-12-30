/** Keeps one `gora-core`: started at the first call, started again (with a growing wait) after it dies, stopped with the server. */
import { spawn } from "node:child_process"
import { accessSync, constants, createReadStream, readFileSync } from "node:fs"
import { join } from "node:path"
import { Writable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { getRuntime } from "../../runtime"
import { connect, NativeError, type CallOptions, type Connection, type ConnectionOptions, type NativeChild, type NativeReply } from "./client"
import { featureOf, noteCall } from "./health"
import { answerHostCall } from "./host"

export interface SupervisorOptions {
  /** The binary, or null when there is none. */
  findBinary?: () => string | null
  spawn?: (binary: string) => NativeChild
  log?: (line: string) => void
  now?: () => number
  version?: number
  helloTimeoutMs?: number
  /** Answers what `gora-core` asks; the registered handlers by default. */
  onHost?: ConnectionOptions["onHost"]
  /** After a call timed out, how long a ping may take before the process counts as hung. */
  pingTimeoutMs?: number
  /** Resident memory over this restarts the process (`GORA_CORE_MAX_MB`, 4096); 0 = no limit. */
  maxRssBytes?: number
  readRss?: (pid: number) => number | null
  memoryCheckMs?: number
}

export interface NativeProcessState {
  /** There is a binary to run. */
  binary: boolean
  running: boolean
  pid: number | null
  restarts: number
  /** Why the last process ended. */
  lastExit: string | null
  rssBytes: number
  peakRssBytes: number
}

/** Waits between restarts; the last one repeats. */
const BACKOFF_MS = [0, 500, 2000, 5000, 15_000, 30_000]
/** A process that lived this long was healthy: its end starts the waits over. */
const HEALTHY_MS = 60_000
const PING_TIMEOUT_MS = 10_000
const MEMORY_CHECK_MS = 30_000
/** Over the limit a busy process is let finish; this far over it is not. */
const KILL_AT = 1.5

/** Resident memory from procfs; null where there is none (only Linux has it). */
export function residentBytes(pid: number): number | null {
  try {
    const kb = /^VmRSS:\s+(\d+) kB/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]
    return kb ? Number(kb) * 1024 : null
  } catch {
    return null
  }
}

const maxRssFromEnv = (env: NodeJS.ProcessEnv = process.env): number => {
  const mb = Number(env.GORA_CORE_MAX_MB || 4096)
  return (Number.isFinite(mb) && mb >= 0 ? mb : 4096) * 1024 * 1024
}

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** `GORA_CORE_BIN`, else the binary shipped with the app's resources. */
export function findCoreBinary(env: NodeJS.ProcessEnv = process.env, resourceDirs: () => string[] = defaultResourceDirs, platform = process.platform): string | null {
  if (env.GORA_CORE_BIN) return executable(env.GORA_CORE_BIN) ? env.GORA_CORE_BIN : null
  const name = platform === "win32" ? "gora-core.exe" : "gora-core"
  return resourceDirs().map((dir) => join(dir, name)).find(executable) ?? null
}

function defaultResourceDirs(): string[] {
  const dirs: string[] = []
  try {
    dirs.push(getRuntime().host.resources.binDir)
  } catch { /* no runtime (tools, tests) */ }
  const resources = (process as { resourcesPath?: string }).resourcesPath
  if (resources) dirs.push(join(resources, "bin"))
  return dirs
}

export class NativeSupervisor {
  private connection: Connection | null = null
  /** Processes that have not ended: a dropped one may still be writing. */
  private readonly running = new Set<Connection>()
  private failures = 0
  private startedAt = 0
  private nextStartAt = 0
  private stopped = false
  /** A binary that cannot be used (another protocol): no point in trying it again. */
  private rejected: string | null = null
  private readonly missingMethods = new Set<string>()
  private readonly listeners = new Map<string, Set<(p: unknown) => void>>()
  private readonly log: (line: string) => void
  private readonly now: () => number
  private starts = 0
  private lastExit: string | null = null
  private death: NativeError | undefined
  private pid: number | null = null
  private rss = 0
  private peakRss = 0
  private memoryTimer: ReturnType<typeof setInterval> | null = null
  private probing = false

  constructor(private readonly options: SupervisorOptions = {}) {
    this.log = options.log ?? ((line) => console.warn(`[native] ${line}`))
    this.now = options.now ?? Date.now
  }

  private binary(): string | null {
    const path = (this.options.findBinary ?? findCoreBinary)()
    return path === this.rejected ? null : path
  }

  /** False when a call would certainly fail: the caller then does the work itself. */
  available(method?: string): boolean {
    if (this.stopped || (method && this.missingMethods.has(method))) return false
    if (this.connection) return true
    return this.now() >= this.nextStartAt && this.binary() !== null
  }

  /** An event of `gora-core`, or `started` / `exited` of the process itself (a service holding state starts it again). */
  on(event: string, listener: (p: unknown) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    this.listeners.set(event, set.add(listener))
    return () => void set.delete(listener)
  }

  private emit(event: string, p: unknown): void {
    this.listeners.get(event)?.forEach((listener) => {
      try {
        listener(p)
      } catch (error) {
        this.log(`event ${event} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  state(): NativeProcessState {
    return { binary: this.binary() !== null, running: this.connection !== null, pid: this.pid, restarts: Math.max(0, this.starts - 1), lastExit: this.lastExit, rssBytes: this.rss, peakRssBytes: this.peakRss }
  }

  /** `Connection.unfinished` over every process that has not ended. */
  unfinished(match: (method: string) => boolean): Promise<unknown> | null {
    const found = [...this.running].flatMap((connection) => connection.unfinished(match) ?? [])
    return found.length ? Promise.all(found) : null
  }

  /** Reads the binary and starts it ahead of the first call: from a busy disk that call would wait seconds for both. */
  async warm(): Promise<void> {
    const binary = this.binary()
    if (!binary || this.connection || this.stopped) return
    try {
      // one sequential read into the page cache; the process then maps the same pages
      await pipeline(createReadStream(binary), new Writable({ write: (_chunk, _encoding, done) => done() }))
      await this.call("ping")
    } catch (error) {
      this.log(`could not be started ahead: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** For the memory probe of the heap watchdog. */
  memoryBytes(): number {
    return this.rss
  }

  private start(): Connection {
    if (this.connection) return this.connection
    if (this.stopped) throw new NativeError("UNAVAILABLE", "gora-core is stopped")
    if (this.now() < this.nextStartAt) throw Object.assign(new NativeError("UNAVAILABLE", "gora-core is waiting to be started again"), { incident: this.death })
    const binary = this.binary()
    if (!binary) throw new NativeError("UNAVAILABLE", "there is no gora-core binary")
    let child: NativeChild
    try {
      child = (this.options.spawn ?? ((path) => spawn(path, [], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true })))(binary)
    } catch (error) {
      this.delayRestart()
      throw new NativeError("UNAVAILABLE", `gora-core could not be run: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.startedAt = this.now()
    this.missingMethods.clear()
    const connection: Connection = connect(child, {
      version: this.options.version,
      helloTimeoutMs: this.options.helloTimeoutMs,
      log: this.log,
      onHost: this.options.onHost ?? answerHostCall,
      onEvent: (name, p) => this.emit(name, p),
      onClose: (reason) => {
        if (this.connection !== connection) return
        this.drop()
        this.lastExit = reason.message
        this.death = reason
        if (reason.code === "VERSION") this.rejected = binary
        if (this.stopped) return
        this.log(`${reason.message}; restart ${this.starts} at the next call`)
        this.delayRestart()
        this.emit("exited", { reason: reason.code })
      },
    })
    this.connection = connection
    this.running.add(connection)
    void connection.gone.then(() => this.running.delete(connection))
    this.pid = child.pid ?? null
    this.starts++
    this.watchMemory(child, connection)
    void connection.ready.then(() => this.emit("started", { restarts: this.starts - 1 }), () => {})
    return connection
  }

  private drop(): void {
    this.connection = null
    this.pid = null
    this.rss = 0
    if (this.memoryTimer) clearInterval(this.memoryTimer)
    this.memoryTimer = null
  }

  private watchMemory(child: NativeChild, connection: Connection): void {
    const max = this.options.maxRssBytes ?? maxRssFromEnv()
    const pid = child.pid
    if (!pid) return
    this.memoryTimer = setInterval(() => {
      const rss = (this.options.readRss ?? residentBytes)(pid)
      if (rss === null || this.connection !== connection) return
      this.rss = rss
      this.peakRss = Math.max(this.peakRss, rss)
      if (max <= 0 || rss <= max || (connection.busy() && rss <= max * KILL_AT)) return
      connection.kill(new NativeError("CRASHED", `gora-core held ${Math.round(rss / 1048576)} MB of memory and was ended`))
    }, this.options.memoryCheckMs ?? MEMORY_CHECK_MS)
    this.memoryTimer.unref?.()
  }

  /** A call that was not answered: a process that does not answer a ping either is hung, and is ended. */
  private async probe(connection: Connection): Promise<void> {
    if (this.probing) return
    this.probing = true
    try {
      await connection.call("ping", null, { timeoutMs: this.options.pingTimeoutMs ?? PING_TIMEOUT_MS })
    } catch (error) {
      if (error instanceof NativeError && error.code === "TIMEOUT") connection.kill(new NativeError("CRASHED", "gora-core did not answer and was ended"))
    } finally {
      this.probing = false
    }
  }

  private delayRestart(): void {
    if (this.startedAt > 0 && this.now() - this.startedAt >= HEALTHY_MS) this.failures = 0
    this.nextStartAt = this.now() + BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)]!
    this.failures++
    this.startedAt = 0
  }

  async call<T = unknown>(method: string, params?: unknown, options?: CallOptions): Promise<NativeReply<T>> {
    const feature = options?.feature ?? featureOf(method)
    const began = performance.now()
    let connection: Connection | null = null
    try {
      connection = this.start()
      const reply = await connection.call<T>(method, params, options)
      noteCall(feature, performance.now() - began)
      return reply
    } catch (error) {
      const code = error instanceof NativeError ? error.code : "INTERNAL"
      const incident = error instanceof NativeError ? (error.incident ?? error) : undefined
      noteCall(feature, performance.now() - began, code, Date.now(), this.log, incident)
      if (code === "NO_METHOD") this.missingMethods.add(method)
      if (code === "TIMEOUT" && connection && this.connection === connection) void this.probe(connection)
      throw error
    }
  }

  /** For good: later calls fail as unavailable. */
  async stop(graceMs?: number): Promise<void> {
    this.stopped = true
    const connection = this.connection
    this.drop()
    await connection?.close(graceMs)
  }
}
