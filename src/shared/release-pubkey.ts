import { RELEASE_PUBLIC_KEY_BASE64 } from "./release-key"
import { GITHUB_RELEASE_PUBLIC_KEY_BASE64 } from "./release-key-github"

/**
 * Release public keys pinned in the desktop app. An update is installed only when its manifest signature
 * verifies under one of these keys (`verifyManifestSignature`, src/main/lib/updates/signing.ts). The one place the
 * key is written is `release-key.ts` (`RELEASE_PUBLIC_KEY_BASE64`, also what the server trusts and what Gora Mobile
 * pins: `scripts/release/check-pinned-key.mjs` compares them before every publish). The private half stays on the
 * server host (`/root/.gora-release/ed25519`, root only); it is separate from the macOS code-signing identity and
 * the mobile enrollment key.
 *
 * To rotate, ship a build listing both the outgoing and the new key here before releases signed with the new key are
 * published. A client with no pinned key must refuse every update.
 */
export const PINNED_RELEASE_PUBLIC_KEYS: readonly string[] = [RELEASE_PUBLIC_KEY_BASE64]
/** The Gora server source verifies only against this list (the server's own release key). */
export const PINNED_SERVER_RELEASE_KEYS: readonly string[] = PINNED_RELEASE_PUBLIC_KEYS
/**
 * The GitHub source verifies only against this list: the dedicated key CI signs GitHub Release manifests with
 * (`release-key-github.ts`). A manifest signed by the server key is NOT accepted from GitHub, and the other way round.
 */
export const PINNED_GITHUB_RELEASE_KEYS: readonly string[] = [GITHUB_RELEASE_PUBLIC_KEY_BASE64]
