/**
 * Keys and passwords in what is about to leave the server. The rules are Gora's own: key shapes from `secret-patterns`
 * (the composer's warning) and `secrets/detect` (private keys, GitLab, Google), names from the Mac mirror (`.env`, `*.pem`).
 * A name alone never accuses source code: `src/lib/secrets/index.ts` is judged by its content.
 */
import { SCANNED_CONFIG, SCANNED_MAX_BYTES, isSecretPath } from "../../../shared/mac-mirror"
import { findSecrets } from "../../../shared/secret-patterns"
import { detectSecrets, type SecretKind } from "../../../shared/secrets/detect"

export { SCANNED_MAX_BYTES }

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|go|rs|java|kt|kts|swift|c|cc|cpp|h|hpp|m|mm|cs|php|dart|lua|ex|exs|erl|scala|clj|sql|sh|css|scss|less|html?|mdx?|rst|txt|svg)$/i
/** Not text: never read for keys. */
export const BINARY_FILE = /\.(?:png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|psd|mp[34]|m4[av]|mov|avi|mkv|webm|wav|ogg|flac|aac|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|xz|bz2|7z|rar|jar|wasm|so|dylib|dll|exe|bin|dmg|apk|aab|ipa|glb|gltf|fbx|blend|sqlite3?|db)$/i
/** One cheap pass that says whether the exact rules are worth running. */
const HINT = /sk-|gh[pousr]_|github_pat_|AKIA|ASIA|xox[abprs]-|eyJ|glpat-|AIza|PRIVATE KEY-----|:\/\/[^\s/@:]+:[^\s/@]+@/
const URL_PASSWORD = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:([^\s/@]+)@([^\s/:?"']+)/gi
const LOCAL_HOST = /^(?:localhost|127\.|0\.0\.0\.0|::1|host|db|postgres|mysql|redis|mongo|example|.*\.example\.|.*\.local$)/i
const EXTRA: Partial<Record<SecretKind, string>> = { pem: "key", gitlab: "GitLab", google: "Google" }

/** A file that is a secret by its name (`.env`, `id_rsa`, `credentials.json`), code and docs excepted. */
export function secretByName(path: string): boolean {
  return isSecretPath(path) && !CODE_FILE.test(path)
}

/** The first key-shaped thing in a text: whose key it is, or null. */
export function secretInText(path: string, text: string): string | null {
  if (!HINT.test(text)) return null
  const found = findSecrets(text)[0]
  if (found) return found.kind
  for (const detection of detectSecrets(text)) {
    const kind = EXTRA[detection.kind]
    if (kind) return kind
  }
  if (SCANNED_CONFIG.test(path)) {
    for (const match of text.matchAll(URL_PASSWORD)) {
      if (!LOCAL_HOST.test(match[2]!) && !/^(?:\$|<|\{|password$|pass$|xxx|\*{3})/i.test(match[1]!)) return "password"
    }
  }
  return null
}

/** The start of a file as text; null for a binary one (a NUL byte in its first 8 KB). */
export function asText(buffer: Buffer): string | null {
  const head = buffer.length > SCANNED_MAX_BYTES ? buffer.subarray(0, SCANNED_MAX_BYTES) : buffer
  return head.subarray(0, 8192).includes(0) ? null : head.toString("utf8")
}

/** Lets other work of the server run between files: call it often, it waits only when the slice is used up. */
export function createBreather(sliceMs = 12): () => Promise<void> {
  let since = performance.now()
  return async () => {
    if (performance.now() - since < sliceMs) return
    await new Promise<void>((resolve) => setImmediate(resolve))
    since = performance.now()
  }
}
