/**
 * A separate copy of libsodium for deriving a key from a password. Argon2id takes 256 MB, and a WebAssembly memory never shrinks: in
 * the shared copy those 256 MB stayed with the app until it was closed. A copy is used once and dropped, the next one (4 MB) is loaded meanwhile.
 */
import { createRequire } from "node:module"
import type Sodium from "libsodium-wrappers-sumo"

type SodiumModule = typeof Sodium
const PACKAGES = /[\\/]node_modules[\\/](?:.*[\\/])?libsodium(?:-wrappers)?-sumo[\\/]/

let spare: SodiumModule | null = null
let loading: Promise<void> | null = null

async function loadCopy(): Promise<SodiumModule> {
  // a require of its own: the shared one would keep the copy among its children
  const load = createRequire(__filename)
  const shared = new Map<string, NodeJS.Module>()
  const drop = (keep: boolean) => {
    for (const [key, value] of Object.entries(load.cache)) {
      if (!value || !PACKAGES.test(key)) continue
      if (keep) shared.set(key, value)
      delete load.cache[key]
    }
  }
  drop(true)
  let copy: SodiumModule
  try { copy = load("libsodium-wrappers-sumo") as SodiumModule } finally {
    drop(false)
    for (const [key, value] of shared) load.cache[key] = value
  }
  await copy.ready
  return copy
}

/** Loads the next copy; without one the shared libsodium does the work, as before. */
export function preparePwhash(): Promise<void> {
  if (spare) return Promise.resolve()
  loading ??= loadCopy().then((copy) => { spare = copy }, () => {}).finally(() => { loading = null })
  return loading
}

/** The copy to derive one key with; the caller lets go of it afterwards. */
export function takePwhash(shared: SodiumModule): SodiumModule {
  const copy = spare
  spare = null
  setTimeout(() => void preparePwhash(), 1000).unref?.()
  return copy ?? shared
}
