/**
 * Public half of the key that signs the update manifests published with GitHub Releases of github.com/coytx/gora
 * (assets `gora-update-<product>.json` and `.sig`). CI signs with the private half, held only in the GitHub Actions
 * secret `GORA_RELEASE_GH_KEY`; the private half is kept offline by the maintainers.
 * It is a different key from the Gora server's release key (`release-key.ts`): the GitHub source of the updater accepts
 * only this one, the server source only the other. Raw Ed25519 public key, base64. Kept in its own file so that
 * `scripts/release/check-pinned-key.mjs` (which reads `release-key.ts`) can never mix the two up.
 * Rotating: ship a build that lists both the old and the new key in `PINNED_GITHUB_RELEASE_KEYS` before signing with the new one.
 */
export const GITHUB_RELEASE_PUBLIC_KEY_BASE64 = "ZWlZBngCHP5R2uh3HomQwh3l5fsJaiUxkzA7W1VvLwQ="
