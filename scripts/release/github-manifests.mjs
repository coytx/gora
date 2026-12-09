#!/usr/bin/env node
// Builds and signs the per-product update manifests that the desktop updater reads from a GitHub Release.
// Node built-ins only, so CI can run it with nothing installed.
//
//   GORA_RELEASE_GH_KEY="$(cat key.pem)" node scripts/release/github-manifests.mjs \
//     --assets assets --version 0.0.116 --build 1765300000 --notes notes.md --min-server 0.0.116 --commit "$GITHUB_SHA"
//
// For every desktop product whose artifact exists in --assets it writes, next to the artifact,
//   gora-update-<product>.json   the manifest, exact bytes JSON.stringify(m, null, 2) + "\n" (same schema as the server store)
//   gora-update-<product>.sig    base64 Ed25519 signature of those bytes
// --skip desktop-win-x64,...   leaves those products out (CI passes the Windows product when the repository variable
//                              GORA_UPDATE_ENABLE_WINDOWS is not "true": the Windows install path is untested and has no rollback)
// The private key (PKCS8 PEM, Ed25519) is read only from the environment variable GORA_RELEASE_GH_KEY. It is never written,
// logged or put into an error message. Before exiting 0 the script verifies every signature with the public key derived from
// the private one. A missing artifact skips that product with a ::warning:: line; no artifact at all is an error.
// Exit codes: 0 ok, 1 failure, 2 bad usage.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const MAX_NOTES_CHARS = 8000

/** product -> exact asset file name for a version (the artifact names release.yml uploads). */
export function artifactFor(product, version) {
  switch (product) {
    case "desktop-mac-arm64": return `Gora-${version}-mac-arm64.zip`
    case "desktop-mac-x64": return `Gora-${version}-mac-x64.zip`
    case "desktop-win-x64": return `Gora-Setup-${version}-win-x64.exe`
    case "desktop-linux-x64": return `Gora-${version}-linux-x86_64.AppImage`
    default: throw new Error(`unknown product ${product}`)
  }
}
export const PRODUCTS = ["desktop-mac-arm64", "desktop-mac-x64", "desktop-win-x64", "desktop-linux-x64"]

export function manifestFileName(product) { return `gora-update-${product}.json` }
export function signatureFileName(product) { return `gora-update-${product}.sig` }

function fail(message, code = 1) {
  console.error(`github-manifests: ${message}`)
  process.exit(code)
}

function loadPrivateKey(text) {
  // Secrets pasted into a single-line field often carry literal "\n" sequences.
  const pem = text.includes("\n") ? text : text.replace(/\\n/g, "\n")
  let key
  try { key = createPrivateKey(pem) } catch { throw new Error("GORA_RELEASE_GH_KEY is not a valid PKCS8 PEM private key") }
  if (key.asymmetricKeyType !== "ed25519") throw new Error("GORA_RELEASE_GH_KEY is not an Ed25519 key")
  return key
}

export function sha256OfFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

/** Builds manifests for every product that has an artifact. Returns { written: string[], skipped: string[], publicKey }. */
export function buildManifests(options) {
  const { assets, version, build, notes, minServer, commit, keyText, publishedAt, skip = [] } = options
  if (!SEMVER.test(version)) throw new Error(`version is not semver: ${version}`)
  if (!SEMVER.test(minServer)) throw new Error(`min-server is not semver: ${minServer}`)
  if (!/^[1-9]\d{0,14}$/.test(String(build))) throw new Error(`build must be a positive integer, got ${build}`)
  if (!existsSync(assets) || !statSync(assets).isDirectory()) throw new Error(`assets directory not found: ${assets}`)
  const key = loadPrivateKey(keyText)
  const publicKey = createPublicKey(key)
  const channel = version.includes("-") ? "beta" : "stable"
  const cut = notes.length > MAX_NOTES_CHARS ? `${notes.slice(0, MAX_NOTES_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : notes
  const written = []
  const skipped = []
  for (const product of PRODUCTS) {
    if (skip.includes(product)) continue
    const artifact = artifactFor(product, version)
    const path = join(assets, artifact)
    if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size === 0) { skipped.push(product); continue }
    const manifest = {
      product, channel, version, build: Number(build), minServerVersion: minServer, artifact,
      sha256: sha256OfFile(path), size: statSync(path).size,
      notes: { ru: cut, en: cut }, publishedAt: publishedAt ?? new Date().toISOString(),
      ...(commit ? { commit: String(commit).slice(0, 12) } : {}),
    }
    const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8")
    const signature = sign(null, bytes, key)
    if (!verify(null, bytes, publicKey, signature)) throw new Error(`signature of ${product} does not verify`)
    writeFileSync(join(assets, manifestFileName(product)), bytes)
    writeFileSync(join(assets, signatureFileName(product)), `${signature.toString("base64")}\n`)
    written.push(product)
  }
  if (written.length === 0) throw new Error(`no desktop artifact for version ${version} found in ${assets}`)
  const der = publicKey.export({ format: "der", type: "spki" })
  return { written, skipped, publicKey: der.subarray(der.length - 32).toString("base64") }
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

import { pathToFileURL } from "node:url"
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const keyText = process.env.GORA_RELEASE_GH_KEY
  if (!keyText || !keyText.trim()) fail("GORA_RELEASE_GH_KEY is not set", 2)
  const assets = arg("assets")
  const version = arg("version")
  const build = arg("build")
  const minServer = arg("min-server")
  if (!assets || !version || !build || !minServer) fail("usage: --assets <dir> --version <x.y.z> --build <n> --min-server <x.y.z> [--notes <file>] [--commit <sha>]", 2)
  const notesFile = arg("notes")
  let notes = ""
  try { notes = notesFile ? readFileSync(notesFile, "utf8").trim() : "" } catch { fail(`cannot read notes file ${notesFile}`) }
  try {
    const result = buildManifests({ assets, version, build, notes, minServer, commit: arg("commit"), keyText: keyText.trim(), skip: (arg("skip") ?? "").split(",").map((x) => x.trim()).filter(Boolean) })
    for (const product of result.skipped) console.log(`::warning::no artifact for ${product} (${artifactFor(product, version)}): no update manifest for it`)
    for (const product of result.written) console.log(`signed ${manifestFileName(product)}`)
    console.log(`public key ${result.publicKey}`)
  } catch (error) {
    fail(error instanceof Error ? error.message : "failed")
  }
}
