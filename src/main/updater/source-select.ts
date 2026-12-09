/** Which update to take when several sources offer one. Pure. */
import { compareVersions, type OfferSource, type ReleaseManifest, type UpdateSource } from "../../shared/updates"
import type { SigningKind } from "./mac-verify"

export interface SourceOffer {
  source: OfferSource
  manifest: ReleaseManifest
}

/**
 * The highest version wins; at the same version the server offer wins (its build is the one the connected server was
 * released with, and builds of the two sources are never compared with each other). `setting` restricts the sources.
 */
export function chooseOffer<T extends SourceOffer>(offers: readonly T[], setting: UpdateSource): T | null {
  const usable = offers.filter((o) => setting === "auto" || o.source === setting)
  let best: T | null = null
  for (const offer of usable) {
    if (!best) { best = offer; continue }
    const order = compareVersions(offer.manifest.version, best.manifest.version)
    if (order > 0 || (order === 0 && offer.source === "server" && best.source !== "server")) best = offer
  }
  return best
}

/**
 * Whether `auto` asks GitHub. On a Mac whose app is not ad-hoc signed (a Developer ID or a local signing identity)
 * the ad-hoc GitHub builds would be downloaded only to be refused, so Auto leaves GitHub out there; an explicit
 * «GitHub» setting still asks. Other platforms, and a Mac whose signing is unknown, ask.
 */
export function autoAsksGithub(platform: string, signing: SigningKind | null): boolean {
  if (platform !== "darwin") return true
  return signing === null || signing === "adhoc"
}
