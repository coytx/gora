/**
 * Public half of the release signing key, pinned in every client and trusted by
 * the server. The private half lives only on the server host
 * (`/root/.gora-release/ed25519`, root-only) and never leaves it. Raw Ed25519
 * public key, base64. Same file and export as the desktop updater branch so the
 * two merge without a conflict. Rotating the key means shipping a build that
 * carries the new key before releases signed with it are published.
 */
export const RELEASE_PUBLIC_KEY_BASE64 = "6G3Mq4ppZJVVzuz0qZ12SJwnvN7JETY+LdvklirHSY8="
