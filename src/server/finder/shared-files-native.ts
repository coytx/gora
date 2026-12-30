/**
 * The shared-file index kept by `gora-core` (`files.*`): Node holds no record of it. It writes the changes the passes
 * report to agents.db (`files.metadata` / `files.ack`), starts the service again after the sidecar's restart and asks.
 */
import { randomUUID } from "node:crypto"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type Database from "better-sqlite3"
import { nativeCore, NativeError, type CallOptions, type NativeReply } from "../../main/lib/native"
import { watched } from "../../main/lib/native/heartbeat"
import { SharedFileError, type SharedFileIndex, type SharedFileRecord } from "./shared-files"
import { applySharedFileUpdates, type MetadataUpdate } from "./shared-files-metadata"

type Awaitable<T> = T | Promise<T>
type PageInput = Parameters<SharedFileIndex["page"]>[0]

/** The index as its users see it: the TypeScript one answers at once, the sidecar's a turn later. */
export interface SharedIndex {
  get(id: string): Awaitable<SharedFileRecord | undefined>
  getByPath(rootId: string, relativePath: string): Awaitable<SharedFileRecord | undefined>
  size(): Awaitable<number>
  page(input: PageInput): Awaitable<ReturnType<SharedFileIndex["page"]>>
  refresh(paths: ReadonlyArray<{ rootId: string; relativePath: string }>): Promise<unknown>
  reconcileQuiet(): Promise<void>
  readVersion(id: string): Promise<{ record: SharedFileRecord; version: string; data: Buffer }>
  writeIfVersion(id: string, expectedVersion: string, content: Uint8Array | AsyncIterable<Uint8Array>): Promise<SharedFileRecord>
}

/** The call was not made: the TypeScript index takes over. */
export class NativeGivenUp extends Error {}

/** Longer than any pass, load or hash of a healthy process. */
const START_TIMEOUT_MS = 10 * 60_000
const PASS_TIMEOUT_MS = 30 * 60_000
/** How long a call waits for a sidecar that is being started again. */
const RETURN_WAIT_MS = 30_000
const WAIT_STEP_MS = 100
/** A larger new content goes through a staged file instead of the pipe. */
const INLINE_WRITE_BYTES = 4 * 1024 * 1024
/** A restricted device's page is filtered here, one piece of the index at a time. */
const PAGE_PIECE = 5_000
const BROKEN_AFTER = 5
const BROKEN_WINDOW_MS = 10 * 60_000

const SHARED_CODES = new Set(["PATH_OUTSIDE_ROOT", "FILE_CONFLICT", "SOURCE_MISSING", "READ_ONLY", "UNSTABLE_SOURCE", "FILE_TOO_LARGE"])
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const codeOf = (error: unknown) => (error instanceof NativeError ? error.code : undefined)

/** Ends of the sidecar and failed starts, kept across sessions: too many in a while and TypeScript takes the index back. */
let failures: number[] = []
const noteFailure = (now = Date.now()) => { failures = [...failures.filter((at) => now - at < BROKEN_WINDOW_MS), now] }
export const nativeIndexBroken = (now = Date.now()): boolean => failures.filter((at) => now - at < BROKEN_WINDOW_MS).length >= BROKEN_AFTER
export const resetNativeIndexFailures = (): void => { failures = [] }

export interface NativeIndexOptions {
  profileRoot: string
  filesRoot: string
  sqlite: Database.Database
  watch?: boolean
  purgeDelayMs?: number
  log: (line: string) => void
  /** True when nothing should wait for the sidecar any more (switched off, no binary, broken). */
  giveUp: () => boolean
}

export function createNativeIndex(options: NativeIndexOptions) {
  const core = nativeCore()
  const staging = join(options.profileRoot, "data", "shared-files-staged")
  let started: Promise<void> | null = null
  let closed = false
  let revival: ReturnType<typeof setTimeout> | null = null
  /** The hidden set the sidecar has; null after a call that failed to say it. */
  let sentHidden: string | null = ""
  // left by a save that a restart cut off
  const cleaned = rm(staging, { recursive: true, force: true }).catch(() => {})

  async function store(event: unknown): Promise<void> {
    const { seq, updates } = event as { seq: number; updates: MetadataUpdate[] }
    let ack: { seq: number; ok: boolean; error?: string } = { seq, ok: true }
    try { applySharedFileUpdates(options.sqlite, updates) }
    catch (error) { ack = { seq, ok: false, error: message(error) } }
    // not answered = not stored for the sidecar: the next pass finds the change again
    await core.call("files.ack", ack).catch((error) => options.log(`[shared-files] changes not acknowledged: ${message(error)}`))
  }

  async function waitForProcess(deadline: number): Promise<void> {
    while (!core.available()) {
      if (closed || options.giveUp()) throw new NativeGivenUp("the shared-file index left gora-core")
      if (Date.now() >= deadline) throw new NativeError("UNAVAILABLE", "gora-core is not available")
      await sleep(WAIT_STEP_MS)
    }
  }

  function params() {
    const env = process.env
    const positive = (value: string | undefined) => (Number(value) > 0 ? Number(value) : undefined)
    return {
      profileRoot: options.profileRoot, filesRoot: options.filesRoot, watch: options.watch !== false,
      extraIgnoredPaths: env.GORA_SHARED_FILES_IGNORE_PATHS,
      maxScannedFiles: positive(env.GORA_SHARED_FILES_MAX_FILES), maxDirectoryEntries: positive(env.GORA_SHARED_FILES_MAX_DIR_ENTRIES),
      purgeDelayMs: options.purgeDelayMs ?? (env.GORA_SHARED_FILES_PURGE === "1" ? 30_000 : undefined),
    }
  }

  function start(): Promise<void> {
    if (started) return started
    const attempt = (async () => {
      await cleaned
      await waitForProcess(Date.now() + RETURN_WAIT_MS)
      if (closed) throw new NativeGivenUp("the shared-file index is closed")
      try { await watched(core, () => core.call("files.start", params(), { timeoutMs: START_TIMEOUT_MS })) }
      catch (error) {
        if (codeOf(error) === "ALREADY_STARTED") return
        // an end of the process is counted by the `exited` listener
        if (codeOf(error) !== "CRASHED") noteFailure()
        throw error
      }
    })()
    started = attempt
    attempt.catch((error) => {
      if (started === attempt) started = null
      // also without a caller: the watcher runs only once this succeeds
      if (!(error instanceof NativeGivenUp)) revive(1_000)
    })
    return attempt
  }

  /** The watcher runs in the sidecar: after its end it is started again without waiting for a call. */
  function revive(delay: number): void {
    if (closed || revival) return
    revival = setTimeout(() => {
      revival = null
      if (closed || options.giveUp()) return
      start().catch((error) => options.log(`[shared-files] gora-core could not start the index: ${message(error)}`))
    }, delay)
    revival.unref?.()
  }

  const unsubscribe = [
    core.on("files.metadata", (event) => void store(event)),
    core.on("exited", () => {
      started = null
      sentHidden = ""
      noteFailure()
      revive(200)
    }),
  ]

  async function call<T>(method: string, input: unknown, call: CallOptions & { writes?: boolean } = {}): Promise<NativeReply<T>> {
    const { writes, ...rest } = call
    // counted from the first failure: the call itself may have run for long
    let deadline: number | null = null
    for (;;) {
      try {
        await start()
        await waitForProcess(deadline ?? Date.now() + RETURN_WAIT_MS)
        return await (rest.timeoutMs ? watched(core, () => core.call<T>(method, input, rest)) : core.call<T>(method, input, rest))
      } catch (error) {
        const code = codeOf(error)
        if (code && SHARED_CODES.has(code)) throw new SharedFileError(code as SharedFileError["code"], message(error))
        if (code === "NOT_STARTED") started = null
        // a write that was cut off may have happened: the caller has to look
        const again = code === "UNAVAILABLE" || code === "NOT_STARTED" || (code === "CRASHED" && !writes)
        if (!again || closed || Date.now() >= (deadline ??= Date.now() + RETURN_WAIT_MS)) throw error
        if (options.giveUp()) throw new NativeGivenUp(message(error))
        await sleep(WAIT_STEP_MS)
      }
    }
  }

  const json = <T>(reply: NativeReply): T => JSON.parse(reply.body.toString("utf8")) as T
  const one = async (method: string, input: unknown) => json<SharedFileRecord | null>(await call(method, input)) ?? undefined
  const piece = async (offset: number, limit: number) => json<ReturnType<SharedFileIndex["page"]>>(await call("files.page", { offset, limit }))

  const index: SharedIndex = {
    get: (id) => one("files.get", { id }),
    getByPath: (rootId, relativePath) => one("files.getByPath", { rootId, relativePath }),
    size: async () => (await call<{ size: number }>("files.size", null)).value.size,
    async page(input) {
      const offset = input.offset ?? 0
      if (!input.accept) return piece(offset, input.limit)
      const records: SharedFileRecord[] = []
      let matched = 0
      for (let at = 0; ; at += PAGE_PIECE) {
        const page = await piece(at, PAGE_PIECE)
        for (const record of page.records) {
          if (!input.accept(record)) continue
          if (matched++ >= offset && records.length < input.limit) records.push(record)
        }
        if (at + PAGE_PIECE >= page.total) return { records, total: matched, truncated: matched > offset + records.length }
      }
    },
    async refresh(paths) {
      await call("files.refresh", { paths: paths.map((path) => [path.rootId, path.relativePath]) }, { timeoutMs: PASS_TIMEOUT_MS })
    },
    async reconcileQuiet() {
      await call("files.reconcile", null, { timeoutMs: PASS_TIMEOUT_MS })
    },
    async readVersion(id) {
      const reply = await call<{ record: SharedFileRecord; version: string }>("files.readVersion", { id }, { timeoutMs: PASS_TIMEOUT_MS })
      return { record: reply.value.record, version: reply.value.version, data: reply.body }
    },
    async writeIfVersion(id, expectedVersion, content) {
      const write = async (extra: { sourcePath?: string }, body?: Uint8Array) =>
        json<SharedFileRecord>(await call("files.write", { id, expectedVersion, ...extra }, { body, writes: true, timeoutMs: PASS_TIMEOUT_MS }))
      if (content instanceof Uint8Array && content.byteLength <= INLINE_WRITE_BYTES) return write({}, content)
      await mkdir(staging, { recursive: true, mode: 0o700 })
      const staged = join(staging, randomUUID())
      try {
        await writeFile(staged, content, { mode: 0o600 })
        return await write({ sourcePath: staged })
      } finally { await rm(staged, { force: true }) }
    },
  }

  return {
    index,
    /** Done when the sidecar holds the index. */
    ready: start,
    /** A listing, stat, preview or search of the drive; fails at once when the sidecar is not there. */
    async drive<T>(method: string, input: unknown, hidden: ReadonlySet<string>): Promise<T> {
      if (!core.available() || !started) throw new NativeError("UNAVAILABLE", "the index is not running in gora-core")
      await started
      const listed = [...hidden].sort()
      const signature = listed.join("\n")
      if (signature !== sentHidden) {
        sentHidden = signature
        await core.call("files.hidden", { paths: listed }).catch((error) => {
          if (sentHidden === signature) sentHidden = null
          throw error
        })
      }
      return json<T>(await core.call(`files.${method}`, input))
    },
    /**
     * The sidecar writes nothing any more once this returns. Throws when it could not be told to stop and may still
     * run: the TypeScript index must not open the file then.
     */
    async stop(): Promise<void> {
      if (core.state().running) {
        try { await watched(core, () => core.call("files.stop", null, { timeoutMs: PASS_TIMEOUT_MS })) }
        catch (error) {
          const code = codeOf(error)
          if (code !== "CRASHED" && code !== "UNAVAILABLE") throw error
        }
      }
      closed = true
      if (revival) clearTimeout(revival)
      unsubscribe.forEach((off) => off())
    },
  }
}

export type NativeIndex = ReturnType<typeof createNativeIndex>
