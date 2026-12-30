/**
 * The one switch of the Rust module in the window (crates/web of gora-native): «off» is the TypeScript alone, «shadow» computes
 * both, shows the TypeScript's answer and logs differences and times, «on» uses the module and falls back to the TypeScript.
 * Per device, no screen for it: `localStorage.setItem("gora:native-core", "shadow")`, then reload.
 */
export type NativeMode = "off" | "shadow" | "on"

export const NATIVE_MODE_KEY = "gora:native-core"

export function nativeMode(): NativeMode {
  try {
    const v = globalThis.localStorage?.getItem(NATIVE_MODE_KEY)
    return v === "on" || v === "shadow" ? v : "off"
  } catch {
    return "off"
  }
}
