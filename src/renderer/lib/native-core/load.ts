/** The module on the main thread: loaded once, asked for synchronously, dropped for good after it threw. */
import { nativeMode } from "./mode"
import { reportFailure } from "./report"

export type GoraWeb = typeof import("./gora-web/index.mjs")

let loading: Promise<GoraWeb | null> | null = null
let ready: GoraWeb | null = null
let broken = false

async function fetchModule(): Promise<GoraWeb> {
  const [web, { wasmBytes }] = await Promise.all([import("./gora-web/index.mjs"), import("./wasm-bytes")])
  // compiled off the main thread; what is left to do here is small
  web.initSync({ module: await WebAssembly.compile(wasmBytes()) })
  return web
}

export function loadNative(): Promise<GoraWeb | null> {
  loading ??= fetchModule().then(
    (web) => (ready = web),
    (error) => { broken = true; reportFailure("load", error); return null },
  )
  return loading
}

/** The module if it can be used right now; the first call starts loading it. */
export function nativeNow(): GoraWeb | null {
  if (broken) return null
  if (!ready) void loadNative()
  return ready
}

/** After a throw the instance may be left half done: no further call goes into it. */
export function breakNative(op: string, error: unknown): void {
  broken = true
  reportFailure(op, error)
}

export function resetNativeForTests(): void {
  broken = false
}

// with the switch on, the module is there by the time the first drawing is
if (typeof window !== "undefined" && nativeMode() !== "off") void loadNative()
