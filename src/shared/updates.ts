/**
 * What the desktop updater needs from the shared release contract. The contract
 * itself (manifest schema, ordering, server range) is the server's:
 * `src/main/lib/updates/manifest.ts`; this file only adapts it for the client
 * (platform to product, the decision whether to take a release, the shape of the
 * `updates.latest` answer). There is one manifest format: the artifact field is
 * `artifact`, the checksum file is `SHA256`, the download route is `/updates`.
 */
import {
  compareReleases, compareVersions, DEFAULT_RELEASE_CHANNEL, isReleaseChannel, isServerCompatible, parseManifestBytes, RELEASE_CHANNELS,
  type ReleaseChannel, type ReleaseManifest, type ReleaseProduct,
} from "../main/lib/updates/manifest"

export type { ReleaseManifest }
export type UpdateProduct = ReleaseProduct
export type UpdateChannel = ReleaseChannel
export const UPDATE_CHANNELS = RELEASE_CHANNELS
export const DEFAULT_UPDATE_CHANNEL = DEFAULT_RELEASE_CHANNEL
export const isUpdateChannel = isReleaseChannel
export { compareReleases, compareVersions }

export interface ReleaseNotes {
  ru: string
  en: string
}

/** Authenticated download prefix on the server (src/server/updates-http.ts). */
export const UPDATES_PREFIX = "/updates"

/** The `updates.latest` answer (src/main/lib/updates/service.ts `LatestAnswer`), as far as the client reads it. */
export type LatestStatus = "available" | "up-to-date" | "blocked" | "none" | "unavailable"
export interface OfferedRelease {
  /** The exact `manifest.json` text; the signature covers its UTF-8 bytes. */
  manifestText: string
  /** Base64 Ed25519 signature. */
  signature: string
  /** Authenticated download path on this server (Range supported). */
  artifactPath: string
}
export interface LatestAnswerWire {
  status: LatestStatus
  channel: UpdateChannel
  serverVersion: string
  release: OfferedRelease | null
}

export function desktopProductFor(platform: string, arch: string): UpdateProduct | null {
  if (platform === "darwin" && arch === "arm64") return "desktop-mac-arm64"
  if (platform === "darwin" && arch === "x64") return "desktop-mac-x64"
  if (platform === "win32" && arch === "x64") return "desktop-win-x64"
  if (platform === "linux" && arch === "x64") return "desktop-linux-x64"
  return null
}

export class ManifestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ManifestError"
  }
}

/** Parse and validate manifest text with the server's strict schema (unknown fields are refused); throws `ManifestError`. */
export function parseManifest(text: string): ReleaseManifest {
  const result = parseManifestBytes(Buffer.from(text, "utf8"))
  if (!result.ok) throw new ManifestError(result.errors.join("; "))
  return result.manifest
}

export type ServerRangeVerdict = "ok" | "server-too-old" | "server-too-new"

export function checkServerRange(serverVersion: string, manifest: Pick<ReleaseManifest, "minServerVersion" | "maxServerVersion">): ServerRangeVerdict {
  if (isServerCompatible(manifest, serverVersion)) return "ok"
  try {
    if (compareVersions(serverVersion, manifest.minServerVersion) < 0) return "server-too-old"
    return manifest.maxServerVersion && compareVersions(serverVersion, manifest.maxServerVersion) > 0 ? "server-too-new" : "server-too-old"
  } catch {
    return "server-too-old"
  }
}

/** Where an update offer comes from: the connected Gora server or the GitHub Releases of the public repository. */
export type OfferSource = "server" | "github"
/** The user's choice of source; `auto` asks every available one and takes the highest version. */
export type UpdateSource = "auto" | OfferSource
export const UPDATE_SOURCES: readonly UpdateSource[] = ["auto", "server", "github"]
export function isUpdateSource(value: unknown): value is UpdateSource {
  return typeof value === "string" && (UPDATE_SOURCES as readonly string[]).includes(value)
}

export type UpdateDecision =
  | { kind: "update" }
  | { kind: "none"; reason: "same" | "older" | "wrong-product" | "wrong-channel" | "server-too-old" | "server-too-new" }

/**
 * Should the running build take this release? Never a downgrade, never another
 * product or channel, never a build outside the server's supported range (the
 * client checks the signed range itself, the server's filter is not the only gate).
 */
export function decideUpdate(input: {
  current: { version: string; build: number }
  product: UpdateProduct
  channel: UpdateChannel
  /** The connected server's version; null skips the range check (standalone mode: the update brings its own bundled server). */
  serverVersion: string | null
  candidate: ReleaseManifest
  /** Take only a strictly higher version, never «same version, higher build» (the GitHub source: its builds are not comparable with internal ones). */
  strictVersion?: boolean
}): UpdateDecision {
  const { candidate } = input
  if (candidate.product !== input.product) return { kind: "none", reason: "wrong-product" }
  if (candidate.channel !== input.channel) return { kind: "none", reason: "wrong-channel" }
  if (input.serverVersion !== null) {
    const range = checkServerRange(input.serverVersion, candidate)
    if (range !== "ok") return { kind: "none", reason: range }
  }
  const order = input.strictVersion ? compareVersions(candidate.version, input.current.version) : compareReleases(candidate, input.current)
  if (order === 0) return { kind: "none", reason: "same" }
  if (order < 0) return { kind: "none", reason: "older" }
  return { kind: "update" }
}
