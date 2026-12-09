/**
 * End to end for the GitHub source, with no real GitHub: a fake «github.com» on loopback answers the real URLs of a release
 * (`releases/latest/download/...`, `releases/download/<tag>/...`, the API list) with 302 to a separate asset host, exactly like
 * the real one. The release assets are made by the real CI script (`scripts/release/github-manifests.mjs`, a TEST key), and the
 * real `Updater` (linux AppImage, standalone mode, no server at all) runs check, a download that is cut off and resumed with Range
 * across the redirect, signature / size / sha256 verification, staging, and the install through the generated helper.
 */
import { spawnSync } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/db/kv", () => ({ kv: { get: () => null, set: () => undefined } }))

import { loadPending, loadPersisted } from "../../state"
import { Updater, type UpdaterDeps } from "../../updater"
import { fakeGithubFetch, startFakeGithub, type FakeGithub } from "../fake-github"
import { makeKey, tempDir, type TestKey } from "../release-fixture"

const repo = process.cwd()
const SCRIPT = join(repo, "scripts/release/github-manifests.mjs")
const VERSION = "0.0.116"
const BUILD = 1_765_300_123
const ARTIFACT = `Gora-${VERSION}-linux-x86_64.AppImage`

let key: TestKey
const live: Updater[] = []
const fakes: FakeGithub[] = []
beforeAll(async () => { key = await makeKey("e2e-gh") })
afterEach(async () => { for (const u of live.splice(0)) u.stop(); for (const g of fakes.splice(0)) await g.close() })

/** A fake AppImage that answers the pre-swap self-test the way build ${BUILD} of ${VERSION} would. */
function fakeApp(): Buffer {
  const head = `#!/bin/sh\n# gora-build-marker=${VERSION}+${BUILD}\nif [ -n "$GORA_UPDATE_SELFTEST" ]; then printf 'gora-selftest ok ${VERSION}+${BUILD}' > "$GORA_UPDATE_SELFTEST"; exit 0; fi\nexit 0\n`
  let pad = ""
  for (let i = 0; pad.length < 900_000; i++) pad += `# ${i.toString(16).padStart(8, "0")} ${"x".repeat(40)}\n`
  return Buffer.from(head + pad)
}

/** The CI step: the script builds and signs the assets of a tag; the fake GitHub serves them. */
async function publishLikeCi(g: FakeGithub, version: string, app: Buffer, build: number) {
  const dir = await tempDir("ci")
  const assets = join(dir, "assets")
  await mkdir(assets)
  await writeFile(join(assets, `Gora-${version}-linux-x86_64.AppImage`), app)
  await writeFile(join(dir, "notes.md"), `## ${version}\n- fixes and a GitHub update source`)
  const run = spawnSync(process.execPath, [SCRIPT, "--assets", assets, "--version", version, "--build", String(build), "--notes", join(dir, "notes.md"), "--min-server", "0.0.1", "--commit", "deadbeefcafe0123"], {
    encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", GORA_RELEASE_GH_KEY: await readFile(key.privatePath, "utf8") },
  })
  expect(run.status, run.stderr).toBe(0)
  const { readdirSync, readFileSync } = await import("node:fs")
  const files: Record<string, Buffer> = {}
  for (const name of readdirSync(assets)) files[name] = readFileSync(join(assets, name))
  g.releases.push({ tag: `v${version}`, files })
  g.latest = `v${version}`
}

async function setup(over: Partial<UpdaterDeps> = {}) {
  const g = await startFakeGithub()
  fakes.push(g)
  const userData = await tempDir("e2e-ud")
  const appDir = await tempDir("e2e-app")
  const app = join(appDir, "Gora.AppImage")
  await writeFile(app, "old-app")
  const quit = vi.fn()
  const dead = spawnSync("true").pid!
  const make = () => {
    const u = new Updater({
      userData, platform: "linux", arch: "x64", isPackaged: true, serverMode: false, appVersion: "0.0.115", currentBuild: 1_700_000_000, execPath: "/opt/gora/gora", appImagePath: app, pid: dead,
      publicKeys: [], githubKeys: [key.publicKey], github: { webBase: g.web, apiBase: g.api, fetch: fakeGithubFetch() },
      query: async () => { throw new Error("no server") }, fetchResource: async () => { throw new Error("no server") },
      exec: async () => ({ stdout: "", stderr: "" }), spawnHelper: (c, a) => { spawnSync(c, a) }, quit, log: () => {}, freeBytes: async () => 1e12,
      intervalMs: 1e9, firstCheckDelayMs: 1e9, healthTimeoutMs: 60_000, stableMs: 10, helperWatch: false, selfTest: { seconds: 10 }, ...over,
    })
    live.push(u)
    return u
  }
  return { g, userData, app, make, quit }
}

describe("GitHub update flow (fake GitHub, redirect to an asset host, linux)", () => {
  it("checks, downloads through the redirect with a resume, verifies, stages and installs", async () => {
    const e = await setup()
    const app = fakeApp()
    await publishLikeCi(e.g, VERSION, app, BUILD)
    e.g.cutAfter = 250_000
    const u = e.make()
    const first = await u.check({ manual: true })
    // the first attempt is cut off: reported as unreachable, the partial file stays for the resume
    expect(first.lastCheckResult).toBe("github-unreachable")
    expect(first.phase).toBe("idle")
    const second = await u.check({ manual: true })
    expect(second).toMatchObject({ phase: "ready", lastCheckResult: "available", available: { version: VERSION, build: BUILD, source: "github", size: app.length } })
    expect(second.available!.notes.en).toContain("GitHub update source")
    expect(e.g.requests.some((r) => /^ASSET GET \/dl\/v0\.0\.116\/Gora-0\.0\.116-linux-x86_64\.AppImage bytes=\d+-$/.test(r))).toBe(true)
    const staged = loadPersisted(e.userData).staged!
    expect(staged).toMatchObject({ source: "github", version: VERSION, build: BUILD })
    expect(await readFile(staged.payload)).toEqual(app)

    // install: the helper checks the staged build's self-test (version+build), swaps and records the pending install
    expect(u.install({ restartNow: true })).toBe(true)
    expect(e.quit).toHaveBeenCalled()
    expect(await readFile(e.app)).toEqual(app)
    expect(loadPending(e.userData)).toMatchObject({ toVersion: VERSION, toBuild: BUILD })
  })
  it("a tampered asset is rejected and nothing is staged", async () => {
    const e = await setup()
    const app = fakeApp()
    await publishLikeCi(e.g, VERSION, app, BUILD)
    const tampered = Buffer.from(app)
    tampered[tampered.length - 5] ^= 0xff
    e.g.releases[0]!.files[ARTIFACT] = tampered
    const s = await e.make().check({ manual: true })
    expect(s.lastCheckResult).toBe("invalid")
    expect(s.lastError).toMatch(/signed hash/)
    expect(loadPersisted(e.userData).staged).toBeNull()
  })
  it("a manifest tampered after signing is rejected before any download", async () => {
    const e = await setup()
    await publishLikeCi(e.g, VERSION, fakeApp(), BUILD)
    const files = e.g.releases[0]!.files
    files["gora-update-desktop-linux-x64.json"] = Buffer.from(files["gora-update-desktop-linux-x64.json"]!.toString().replace(`"build": ${BUILD}`, `"build": ${BUILD + 1}`))
    const s = await e.make().check({ manual: true })
    expect(s.lastCheckResult).toBe("bad-signature")
    expect(e.g.requests.some((r) => r.includes(".AppImage"))).toBe(false)
  })
  it("nothing to do when the release is not newer than the running version", async () => {
    const e = await setup({ appVersion: VERSION })
    await publishLikeCi(e.g, VERSION, fakeApp(), BUILD)
    expect((await e.make().check({ manual: true })).lastCheckResult).toBe("up-to-date")
  })
})
