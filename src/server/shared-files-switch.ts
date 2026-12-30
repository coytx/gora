/**
 * Who keeps the shared-file index, by the switch `files`: the TypeScript code in this process (`off`, `shadow`) or
 * `gora-core` (`on`). Both use the same database file and only one has it open: a change of the switch stops one, lets
 * its work end and starts the other, which re-reads nothing but the files that changed. `shadow` compares the drive's
 * listings only; the index is never shadowed, two of them would be two writers.
 */
import { differences } from "../main/lib/native/compare"
import { noteFallback } from "../main/lib/native/health"
import { nativeCore, nativeMode, nativeModeFor } from "../main/lib/native"
import type { NameCatalog } from "./file-manager/core"
import { createNativeIndex, NativeGivenUp, nativeIndexBroken, type NativeIndex, type SharedIndex } from "./finder/shared-files-native"
import { startServerSharedFiles } from "./shared-files-runtime"

export type DriveRead = "list" | "stat" | "readText" | "readNote" | "search"

export interface DriveReads {
  /** `typescript` gives the answer unless the switch is `on`, and also whenever the sidecar does not: its errors are the agents' texts. */
  read<T>(method: DriveRead, input: unknown, typescript: () => Promise<T>, hidden: ReadonlySet<string>): Promise<T>
}

type Options = Parameters<typeof startServerSharedFiles>[0] & {
  /** How often the switch is looked at when nothing asks for the index. */
  checkMs?: number
  /** Tests wait here for a shadow comparison. */
  onShadow?: (done: Promise<void>) => void
}

type TypeScriptService = Awaited<ReturnType<typeof startServerSharedFiles>>
type Backend = { kind: "typescript"; service: TypeScriptService } | { kind: "native"; native: NativeIndex }

/** After a switch that failed. */
const AGAIN_MS = 30_000

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export async function startSharedFiles(options: Options) {
  const log = options.log ?? ((line: string) => console.warn(line))
  const wanted = (): Backend["kind"] => (nativeMode("files") === "on" && nativeCore().state().binary && !nativeIndexBroken() ? "native" : "typescript")
  const openNative = (): Backend => ({
    kind: "native",
    native: createNativeIndex({
      profileRoot: options.profileRoot, filesRoot: options.filesRoot, sqlite: options.sqlite, watch: options.watch,
      purgeDelayMs: options.purgeDelayMs, log, giveUp: () => wanted() !== "native",
    }),
  })
  const openTypeScript = async (): Promise<Backend> => ({ kind: "typescript", service: await startServerSharedFiles(options) })

  /** Null only after both failed to open. */
  let backend: Backend | null
  let switching: Promise<void> | null = null
  /** Set while nothing may use the index. */
  let closed: Promise<void> | null = null
  let running = 0
  let drained: (() => void) | null = null
  let notBefore = 0
  let stopped = false

  if (wanted() === "native") {
    backend = openNative()
    const ready = (backend as { native: NativeIndex }).native.ready()
    // the server does not wait for the load; without a watcher (tests) the first pass is part of the start
    if (options.watch === false) await ready
    else ready.catch((error) => log(`[shared-files] gora-core could not start the index yet: ${message(error)}`))
  } else backend = await openTypeScript()

  const drain = () => new Promise<void>((done) => { if (running === 0) done(); else drained = () => { drained = null; done() } })

  async function change(): Promise<void> {
    const before = backend
    let open!: () => void
    const close = () => { closed = new Promise<void>((done) => { open = () => { closed = null; done() } }) }
    const began = Date.now()
    if (before?.kind === "typescript") {
      // reads and saves go on while the running pass ends
      before.service.stopWatching()
      await before.service.index.settled()
    }
    close()
    try {
      await drain()
      if (before?.kind === "typescript") {
        await before.service.index.settled()
        before.service.stop()
      }
      if (before?.kind === "native") await before.native.stop()
      backend = null
      if (wanted() === "typescript") backend = await openTypeScript()
      else {
        const next = openNative() as Extract<Backend, { kind: "native" }>
        try {
          await next.native.ready()
          backend = next
        } catch (error) {
          await next.native.stop()
          backend = await openTypeScript()
          throw error
        }
      }
      log(`[shared-files] the index is kept by ${backend.kind === "native" ? "gora-core" : "TypeScript"} now (${Date.now() - began} ms)`)
    } finally {
      // `files.start` and `files.stop` drop the sidecar's shadow drive
      beside = null
      open()
    }
  }

  /** Starts the switch when the setting and the backend differ; resolves when it is over. */
  function check(): Promise<void> {
    if (switching) return switching
    if (stopped || backend?.kind === wanted() || Date.now() < notBefore) return Promise.resolve()
    switching = change()
      .catch((error) => {
        notBefore = Date.now() + AGAIN_MS
        log(`[shared-files] switching the index failed: ${message(error)}`)
      })
      .finally(() => { switching = null })
    return switching
  }
  const timer = setInterval(() => void check(), options.checkMs ?? 3_000)
  timer.unref?.()

  async function use<T>(operation: (index: SharedIndex) => T | Promise<T>): Promise<T> {
    void check()
    for (;;) {
      while (closed) await closed
      const used: Backend | null = backend
      if (!used) {
        await check()
        if (!backend) throw new Error("The shared file index is not available")
        continue
      }
      running++
      try { return await operation(used.kind === "native" ? used.native.index : used.service.index) }
      catch (error) {
        if (!(error instanceof NativeGivenUp) || wanted() === used.kind) throw error
      } finally { if (--running === 0) drained?.() }
      await check()
      if (backend === used) throw new Error("The shared file index is not available")
    }
  }

  const index: SharedIndex = {
    get: (id) => use((current) => current.get(id)),
    getByPath: (rootId, relativePath) => use((current) => current.getByPath(rootId, relativePath)),
    size: () => use((current) => current.size()),
    page: (input) => use((current) => current.page(input)),
    refresh: (paths) => use(async (current) => { await current.refresh(paths) }),
    reconcileQuiet: () => use((current) => current.reconcileQuiet()),
    readVersion: (id) => use((current) => current.readVersion(id)),
    writeIfVersion: (id, expectedVersion, content) => use((current) => current.writeIfVersion(id, expectedVersion, content)),
  }

  // The name search of the TypeScript file manager: with the index in the sidecar it walks, and only as the fallback.
  const names = (): NameCatalog | null => (!closed && backend?.kind === "typescript" ? backend.service.catalog : null)
  const catalog: NameCatalog = {
    ready: () => names()?.ready() ?? false,
    searchNames: (input) => names()?.searchNames(input) ?? [],
    forgetDirectory: (rootId, relativePath) => names()?.forgetDirectory?.(rootId, relativePath),
    totals: () => names()?.totals?.() ?? [],
  }

  /** The sidecar's drive beside the TypeScript index (`shadow`), once per process. */
  let beside: Promise<unknown> | null = null
  const unsubscribe = nativeCore().on("exited", () => { beside = null })

  async function shadow<T>(method: DriveRead, input: unknown, typescript: () => Promise<T>): Promise<T> {
    const settled = async <R>(run: () => Promise<R>) => {
      const started = performance.now()
      try { return { value: await run(), ms: Math.round(performance.now() - started), error: undefined } }
      catch (error) { return { value: undefined, ms: Math.round(performance.now() - started), error } }
    }
    const mine = await settled(typescript)
    // taken now: the caller may change the result
    const text = mine.error === undefined ? JSON.stringify(mine.value) : null
    const done = (async () => {
      const theirs = await settled(async () => {
        beside ??= nativeCore().call("files.start", { profileRoot: options.profileRoot, filesRoot: options.filesRoot, shadow: true })
        await beside.catch((error) => { beside = null; throw error })
        return JSON.parse((await nativeCore().call(`files.${method}`, input)).body.toString("utf8")) as unknown
      })
      const times = `ts ${mine.ms} ms, native ${theirs.ms} ms`
      if (text === null || theirs.error !== undefined) {
        const same = text === null && theirs.error !== undefined
        return log(`[native] files.${method} shadow: ${same ? "both refused" : theirs.error !== undefined ? `no native result (${(theirs.error as { code?: string }).code ?? "error"})` : "only TypeScript refused"}; ${times}`)
      }
      const at = differences(JSON.parse(text), theirs.value)
      log(`[native] files.${method} shadow: ${at.length ? `DIFFERENT at ${at.join(", ")}` : "same"}; ${times}`)
    })().catch((error) => log(`[native] files.${method} shadow: comparison failed: ${message(error)}`))
    options.onShadow?.(done)
    if (mine.error !== undefined) throw mine.error
    return mine.value as T
  }

  const drive: DriveReads = {
    async read<T>(method: DriveRead, input: unknown, typescript: () => Promise<T>, hidden: ReadonlySet<string>): Promise<T> {
      const mode = nativeModeFor("files", `files.${method}`)
      if (mode === "off") return typescript()
      void check()
      if (mode === "shadow") return backend?.kind === "typescript" ? shadow(method, input, typescript) : typescript()
      const current = backend
      if (closed || current?.kind !== "native") return typescript()
      running++
      try { return await current.native.drive<T>(method, input, hidden) }
      catch {
        noteFallback("files")
      } finally { if (--running === 0) drained?.() }
      return typescript()
    },
  }

  return {
    index,
    catalog,
    drive,
    kind: (): Backend["kind"] | null => backend?.kind ?? null,
    /** Looks at the switch now and waits for the change it starts. */
    apply: check,
    async stop(): Promise<void> {
      stopped = true
      clearInterval(timer)
      unsubscribe()
      await switching
      if (backend?.kind === "typescript") backend.service.stop()
      // a sidecar that does not answer is ended by the server's shutdown
      else await backend?.native.stop().catch((error) => log(`[shared-files] gora-core did not stop the index: ${message(error)}`))
    },
  }
}

export type SharedFiles = Awaited<ReturnType<typeof startSharedFiles>>
