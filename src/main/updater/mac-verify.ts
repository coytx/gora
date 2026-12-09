/**
 * macOS checks of a downloaded Gora.app before it may replace the running one.
 * The release key vouches for the archive; this also proves the bundle is intact and
 * signed by the same identity as the running app (same designated requirement,
 * identifier and Team ID), so a swapped-in bundle from another signer is refused.
 *
 * Ad-hoc signed apps (the public GitHub builds have no Apple Developer ID) have a designated requirement that is the
 * cdhash of that exact build, so it can never equal the next build's. For a running app that is ad-hoc, the requirement
 * comparison is replaced by: the candidate must be ad-hoc too, with no Team ID, the same bundle identifier and an intact
 * seal. The trust root of an update is the pinned Ed25519 signature on the manifest plus the signed size and sha256, not
 * the Apple signature. A Developer-ID or local-identity app keeps the full check and never moves to an ad-hoc build.
 */
export type Exec = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>

export function parseDesignatedRequirement(output: string): string | null {
  const line = output.split("\n").find((l) => l.startsWith("designated => "))
  return line ? line.slice("designated => ".length).trim() : null
}

export function parseCodesignField(output: string, field: "Identifier" | "TeamIdentifier"): string | null {
  const line = output.split("\n").find((l) => l.startsWith(`${field}=`))
  if (!line) return null
  const value = line.slice(field.length + 1).trim()
  return value === "not set" ? "" : value
}

export type SigningKind = "adhoc" | "identity"

/** `Signature=adhoc` in the verbose codesign report. */
export function isAdhocReport(output: string): boolean {
  return output.split("\n").some((l) => l.trim() === "Signature=adhoc")
}

async function codesignInfo(exec: Exec, app: string) {
  // codesign writes its report to stderr.
  const info = await exec("/usr/bin/codesign", ["-dv", "--verbose=4", app])
  const req = await exec("/usr/bin/codesign", ["-d", "-r-", app])
  const text = `${info.stdout}\n${info.stderr}`
  return {
    identifier: parseCodesignField(text, "Identifier"),
    team: parseCodesignField(text, "TeamIdentifier"),
    designated: parseDesignatedRequirement(`${req.stdout}\n${req.stderr}`),
    adhocReport: isAdhocReport(text),
  }
}

type SigningInfo = Awaited<ReturnType<typeof codesignInfo>>
/** Ad-hoc: the report says so and the requirement is (when readable) a cdhash. */
function kindOf(info: SigningInfo): SigningKind {
  return info.adhocReport && (info.designated === null || /^cdhash\b/.test(info.designated)) ? "adhoc" : "identity"
}

/** How the running Gora.app is signed; null when codesign cannot tell (unsigned or not a bundle). */
export async function runningSigningKind(exec: Exec, app: string): Promise<SigningKind | null> {
  try { return kindOf(await codesignInfo(exec, app)) } catch { return null }
}

/** `definitive`: the bundle itself is at fault (another signing level, identifier, Team ID or requirement, a broken seal). A failed codesign run is not. */
export type MacVerdict = { ok: true } | { ok: false; reason: string; definitive: boolean }

export async function verifyMacBundle(exec: Exec, runningApp: string, newApp: string): Promise<MacVerdict> {
  try {
    await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", newApp])
  } catch (error) {
    // A verify that exits non-zero is a verdict on the bundle; a codesign that could not run at all is not.
    const ran = typeof (error as { code?: unknown } | null)?.code === "number"
    return { ok: false, reason: `codesign verify failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, definitive: ran }
  }
  let running: SigningInfo
  let candidate: SigningInfo
  try {
    running = await codesignInfo(exec, runningApp)
    candidate = await codesignInfo(exec, newApp)
  } catch (error) {
    return { ok: false, reason: `codesign inspection failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, definitive: false }
  }
  const runningKind = kindOf(running)
  const candidateKind = kindOf(candidate)
  if (runningKind === "adhoc") {
    // The requirement of an ad-hoc app is its own cdhash: it cannot match another build, so it is not compared.
    if (candidateKind !== "adhoc") return { ok: false, reason: "the running app is ad-hoc signed but the new bundle is not", definitive: true }
    if ((candidate.team ?? "") !== "") return { ok: false, reason: "the new ad-hoc bundle carries a Team ID", definitive: true }
    if (!candidate.identifier || candidate.identifier !== running.identifier) return { ok: false, reason: "bundle identifier differs from the running app", definitive: true }
    return { ok: true }
  }
  if (candidateKind === "adhoc") return { ok: false, reason: "the new bundle is ad-hoc signed but the running app has a signing identity: refusing to lower the signing level", definitive: true }
  if (!candidate.identifier || candidate.identifier !== running.identifier) return { ok: false, reason: "bundle identifier differs from the running app", definitive: true }
  if ((candidate.team ?? "") !== (running.team ?? "")) return { ok: false, reason: "Team ID differs from the running app", definitive: true }
  if (!candidate.designated || candidate.designated !== running.designated) return { ok: false, reason: "designated requirement differs from the running app", definitive: true }
  return { ok: true }
}

/** `/Applications/Gora.app` from `/Applications/Gora.app/Contents/MacOS/Gora`; null when not inside a .app. */
export function macAppFromExecPath(execPath: string): string | null {
  const match = /^(.*\.app)\/Contents\/MacOS\/[^/]+$/.exec(execPath)
  return match ? match[1]! : null
}
