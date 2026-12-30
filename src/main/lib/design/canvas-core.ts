/**
 * The switch of the canvas for the routers and the store: the work goes to `gora-core` (`canvas.*`) when the switch is on, the
 * TypeScript beside it is the fallback. Errors of the store come back as `DesignStoreError`, so the callers' handling stays.
 */
import { differences } from "../native/compare"
import "./folder-turn"
import { nativeCall, nativeCore, NativeError, nativeModeFor, type CallOptions, type NativeReply } from "../native"
import { neverSent } from "../native/client"
import { watched } from "../native/heartbeat"
import { noteFallback } from "../native/health"
import { DesignStoreError } from "./store"

const STORE_CODES = new Set(["ROOT", "UNSAFE", "LIMIT", "INVALID"])

export async function canvasCore<T = unknown>(method: string, params: Record<string, unknown>, options?: CallOptions): Promise<NativeReply<T>> {
  try {
    // the owner's drag must not wait minutes on a hung process
    return await watched(nativeCore(), () => nativeCall<T>(method, params, options))
  } catch (error) {
    if (error instanceof NativeError && STORE_CODES.has(error.code)) throw new DesignStoreError(error.code as DesignStoreError["code"], error.message)
    throw error
  }
}

/** A step that writes: never both, and TypeScript only when the sidecar certainly did nothing. */
export async function canvasWrite<T>(method: string, native: () => Promise<T>, here: () => Promise<T>): Promise<T> {
  if (nativeModeFor("canvas", method) !== "on") return here()
  try {
    return await native()
  } catch (error) {
    if (!neverSent(error)) throw error
    noteFallback("canvas")
    return here()
  }
}

/**
 * A read: on failure of the sidecar TypeScript reads. In shadow mode both run, the TypeScript answer is used and one line says
 * how long each took and where the answers differ (`drop` names keys that are of one implementation, such as `rev`).
 */
export async function canvasRead<T>(method: string, native: () => Promise<T>, here: () => Promise<T>, drop: readonly string[] = []): Promise<T> {
  const mode = nativeModeFor("canvas", method)
  if (mode === "off") return here()
  if (mode === "shadow") {
    const started = performance.now()
    const ours = await here()
    const ms = performance.now() - started
    void shadow(method, ours, ms, native, drop)
    return ours
  }
  try {
    return await native()
  } catch (error) {
    if (!(error instanceof NativeError)) throw error
    noteFallback("canvas")
    return here()
  }
}

async function shadow<T>(method: string, ours: T, ms: number, native: () => Promise<T>, drop: readonly string[]): Promise<void> {
  const started = performance.now()
  const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null, (key, v: unknown) => (drop.includes(key) ? undefined : v)))
  try {
    const found = differences(plain(ours), plain(await native()))
    console.log(`[native] ${method} shadow: ${found.length ? `differs at ${found.join(", ")}` : "same"}, ts ${Math.round(ms)} ms, core ${Math.round(performance.now() - started)} ms`)
  } catch (error) {
    console.log(`[native] ${method} shadow: failed (${error instanceof NativeError ? error.code : error instanceof DesignStoreError ? error.code : "error"}), ts ${Math.round(ms)} ms`)
  }
}
