/**
 * `gora-core`, the Rust sidecar that does file work and heavy computing outside Node's event loop.
 * Which features use it is switched per feature (`./switches.ts`); what it may ask back is in `./host.ts`.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { NativeError, neverSent, type CallOptions, type NativeReply } from "./client"
import { featureHealth, featureOf, noteFallback, paused } from "./health"
import { registerHostHandler } from "./host"
import { NativeSupervisor } from "./supervisor"
import { NATIVE_FEATURES, nativeMode, nativeOverride, nativeSwitches, type NativeFeature, type NativeMode } from "./switches"

export { NativeError, type CallOptions, type NativeReply } from "./client"
export { registerHostHandler, type HostAnswer, type HostCall, type HostHandler } from "./host"
export { nativeMode, setNativeSwitches, NATIVE_FEATURES, NATIVE_MODES, type NativeFeature, type NativeMode, type NativeSwitches } from "./switches"

let shared: NativeSupervisor | null = null

export function nativeCore(): NativeSupervisor {
  return (shared ??= new NativeSupervisor())
}

export const nativeAvailable = (method?: string): boolean => nativeCore().available(method)

/** Calls sent and not ended in the process (`Connection.unfinished`); it is not started for the question. */
export const nativeUnfinished = (match: (method: string) => boolean): Promise<unknown> | null => shared?.unfinished(match) ?? null

/** Set while a TypeScript step holds gora-core's turn at a design folder: a canvas call of it would wait for itself. */
export const coreTurn = new AsyncLocalStorage<{ open: boolean }>()
export const inCoreTurn = (): boolean => coreTurn.getStore()?.open === true

export const nativeCall = <T = unknown>(method: string, params?: unknown, options?: CallOptions): Promise<NativeReply<T>> =>
  nativeCore().call<T>(method, params, options)

/**
 * The switch of a feature, or `off` when TypeScript has to do the work now: no usable binary, or the feature keeps failing.
 * Not for a store that already moved into the sidecar: that one waits for it.
 */
export function nativeModeFor(feature: NativeFeature, method?: string): NativeMode {
  const mode = nativeMode(feature)
  if (mode !== "off" && (feature === "canvas" || feature === "design") && inCoreTurn()) return "off"
  if (mode === "off" || (nativeAvailable(method) && !paused(feature))) return mode
  noteFallback(feature)
  return "off"
}

/** With the server's start and a changed switch: the first call of a feature does not wait for the program to load. */
export async function warmNativeCore(): Promise<void> {
  if (NATIVE_FEATURES.some((feature) => nativeMode(feature) !== "off")) await nativeCore().warm()
}

// the design tool asks before it draws a frame (`core/services/design/host.rs`)
registerHostHandler("paint.mode", () => ({ value: nativeModeFor("paint", "paint.draw") }))

/** For `runtime.native.status`: the switches as they act, and what the process and the features did. */
export function nativeStatus() {
  const stored = nativeSwitches()
  const override = nativeOverride()
  return {
    override,
    switches: Object.fromEntries(NATIVE_FEATURES.map((feature) => [feature, nativeMode(feature)])) as Record<NativeFeature, NativeMode>,
    stored,
    process: nativeCore().state(),
    features: featureHealth(),
  }
}

/** The sidecar when it can answer, the TypeScript code when there is no binary or it does not know the method. */
export async function withNative<T>(method: string, native: () => Promise<T>, fallback: () => Promise<T>): Promise<T> {
  const instead = () => {
    noteFallback(featureOf(method))
    return fallback()
  }
  if (!nativeAvailable(method)) return instead()
  try {
    return await native()
  } catch (error) {
    if (neverSent(error)) return instead()
    throw error
  }
}

/** With the server's shutdown. The process also ends by itself when Node dies: its stdin closes. */
export async function stopNativeCore(): Promise<void> {
  // the stopped one is kept: a late call during the shutdown must not start a new process
  await shared?.stop()
}

/** Tests: a supervisor of their own, or none. */
export function setNativeCoreForTests(supervisor: NativeSupervisor | null): void {
  shared = supervisor
}
