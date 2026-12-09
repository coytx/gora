import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { generateReleaseKey, verifyManifestSignature } from "../../lib/updates/signing"
import { parseManifestBytes } from "../../lib/updates/manifest"
import { PINNED_GITHUB_RELEASE_KEYS } from "../../../shared/release-pubkey"

const SCRIPT = join(process.cwd(), "scripts/release/github-manifests.mjs")

async function setup(version: string, files: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "gora-ghm-"))
  const assets = join(dir, "assets")
  await import("node:fs/promises").then((fs) => fs.mkdir(assets))
  for (const f of files) await writeFile(join(assets, f), `bytes of ${f}`)
  await writeFile(join(dir, "notes.md"), "## What is new\n- the updater reads GitHub")
  const made = generateReleaseKey(join(dir, "keys"))
  const pem = await readFile(made.privatePath, "utf8")
  return { dir, assets, pem, publicKey: made.publicKey, version }
}

function run(env: { assets: string; dir: string; version: string }, pem: string | undefined, extra: string[] = [], over: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, "--assets", env.assets, "--version", env.version, ...(extra.includes("--build") ? [] : ["--build", "1765300000"]), "--notes", join(env.dir, "notes.md"), "--min-server", "0.0.115", "--commit", "0123456789abcdef0123", ...extra], {
    encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...(pem === undefined ? {} : { GORA_RELEASE_GH_KEY: pem }), ...over },
  })
}

const ALL = (v: string) => [`Gora-${v}-mac-arm64.zip`, `Gora-${v}-mac-x64.zip`, `Gora-Setup-${v}-win-x64.exe`, `Gora-${v}-portable-win-x64.exe`, `Gora-${v}-linux-x86_64.AppImage`, `Gora-${v}-linux-amd64.deb`]

describe("scripts/release/github-manifests.mjs", () => {
  it("writes a manifest and a signature per desktop product that parse and verify", async () => {
    const e = await setup("0.0.116", ALL("0.0.116"))
    const r = run(e, e.pem)
    expect(r.status, r.stderr).toBe(0)
    const names = (await readdir(e.assets)).filter((n) => n.startsWith("gora-update-")).sort()
    expect(names).toEqual(["desktop-linux-x64", "desktop-mac-arm64", "desktop-mac-x64", "desktop-win-x64"].flatMap((p) => [`gora-update-${p}.json`, `gora-update-${p}.sig`]).sort())
    for (const product of ["desktop-linux-x64", "desktop-mac-arm64", "desktop-mac-x64", "desktop-win-x64"]) {
      const bytes = await readFile(join(e.assets, `gora-update-${product}.json`))
      const sig = await readFile(join(e.assets, `gora-update-${product}.sig`), "utf8")
      const parsed = parseManifestBytes(bytes)
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
      if (!parsed.ok) return
      const m = parsed.manifest
      expect(m).toMatchObject({ product, channel: "stable", version: "0.0.116", build: 1765300000, minServerVersion: "0.0.115", commit: "0123456789ab" })
      expect(m.notes.en).toContain("updater reads GitHub")
      expect(verifyManifestSignature(bytes, sig, [e.publicKey])).toBe(true)
      // not signed by the pinned GitHub key of the app (a test key is never that key) and not valid for other bytes
      expect(verifyManifestSignature(bytes, sig, PINNED_GITHUB_RELEASE_KEYS)).toBe(false)
      expect(verifyManifestSignature(Buffer.concat([bytes, Buffer.from(" ")]), sig, [e.publicKey])).toBe(false)
      const artifact = await readFile(join(e.assets, m.artifact))
      expect(m.sha256).toBe(createHash("sha256").update(artifact).digest("hex"))
      expect(m.size).toBe(artifact.length)
    }
    // the portable exe and the .deb are never an update artifact
    for (const n of names) expect(await readFile(join(e.assets, n), "utf8")).not.toMatch(/portable|\.deb/)
    expect(r.stdout + r.stderr).not.toContain("PRIVATE KEY")
    expect(r.stdout + r.stderr).not.toContain(e.pem.split("\n")[1]!)
  })
  it("marks a prerelease version as the beta channel", async () => {
    const e = await setup("1.2.3-beta.4", ALL("1.2.3-beta.4"))
    expect(run(e, e.pem).status).toBe(0)
    const parsed = parseManifestBytes(await readFile(join(e.assets, "gora-update-desktop-linux-x64.json")))
    expect(parsed.ok && parsed.manifest.channel).toBe("beta")
  })
  it("skips a product without an artifact with a warning, and fails when there is none", async () => {
    const e = await setup("0.0.116", ["Gora-0.0.116-linux-x86_64.AppImage"])
    const r = run(e, e.pem)
    expect(r.status).toBe(0)
    expect(r.stdout).toContain("::warning::no artifact for desktop-mac-arm64")
    expect((await readdir(e.assets)).filter((n) => n.endsWith(".json"))).toEqual(["gora-update-desktop-linux-x64.json"])
    const none = await setup("0.0.116", ["README.txt"])
    expect(run(none, none.pem).status).toBe(1)
  })
  it("leaves out the products named in --skip", async () => {
    const e = await setup("0.0.116", ALL("0.0.116"))
    expect(run(e, e.pem, ["--skip", "desktop-win-x64"]).status).toBe(0)
    const names = (await readdir(e.assets)).filter((n) => n.endsWith(".json"))
    expect(names).not.toContain("gora-update-desktop-win-x64.json")
    expect(names).toHaveLength(3)
  })
  it("fails on a missing or garbage key without leaking it", async () => {
    const e = await setup("0.0.116", ALL("0.0.116"))
    expect(run(e, undefined, [], { GORA_RELEASE_GH_KEY: "" }).status).toBe(2)
    const secret = "SUPER-SECRET-NOT-A-KEY-1234567890"
    const bad = run(e, secret)
    expect(bad.status).toBe(1)
    expect(bad.stdout + bad.stderr).not.toContain(secret)
    expect((await readdir(e.assets)).some((n) => n.startsWith("gora-update-"))).toBe(false)
  })
  it("accepts a key whose newlines were flattened to literal backslash-n", async () => {
    const e = await setup("0.0.116", ALL("0.0.116"))
    expect(run(e, e.pem.trim().replace(/\n/g, "\\n")).status).toBe(0)
  })
  it("refuses a bad version and a bad build", async () => {
    const e = await setup("0.0.116", ALL("0.0.116"))
    expect(run({ ...e, version: "v1" }, e.pem).status).toBe(1)
    expect(run(e, e.pem, ["--build", "0"]).status).toBe(1)
  })
})
