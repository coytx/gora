/**
 * End to end, with nothing of the owner's: a real server process (the `updates` procedures and the `/updates` handler
 * of this branch, own temp release store, a TEST key pair) is fed by the real release scripts
 * (`desktop-release.sh publish` -> verify-desktop-artifact -> `gora-release.sh publish`), and the real desktop
 * `Updater` runs against it over HTTP: decision, a download cut off and resumed with Range, signature and hash
 * checks, staging, the generated helper script, the pre-swap self-test (good and broken builds), the health rollback,
 * and the «server too old» answer.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { build } from "esbuild"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/db/kv", () => ({ kv: { get: () => null, set: () => undefined } }))

import { rollbackPathFor } from "../../helper-script"
import { loadPending, loadPersisted } from "../../state"
import { Updater, type UpdaterDeps } from "../../updater"
import { makeKey, tempDir, type TestKey } from "../release-fixture"

const repo = process.cwd()
const TOKEN = "e2e-device-token"
const VERSION = "0.0.114"

let work: string
let root: string
let key: TestKey
let otherKey: TestKey
let cliBundle: string
let child: ChildProcess
let base: string
const serverLog: Array<{ request: string; range: string | null; status: number }> = []
const updaters: Updater[] = []

/** A fake AppImage: a shell script carrying the build marker; answers the self-test the way a good or a broken build would. */
function fakeApp(build: number, mode: "good" | "broken", size = 700_000): Buffer {
  const selfTest = mode === "good" ? `printf 'gora-selftest ok ${VERSION}+${build}' > "$GORA_UPDATE_SELFTEST"` : "exit 1"
  const head = `#!/bin/sh\n# gora-build-marker=${VERSION}+${build}\nif [ -n "$GORA_UPDATE_SELFTEST" ]; then ${selfTest}; exit 0; fi\nexit 0\n`
  let pad = ""
  for (let i = 0; pad.length < size; i++) pad += `# ${i.toString(16).padStart(8, "0")} ${"x".repeat(40)}\n`
  return Buffer.from(head + pad)
}

function releaseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ELECTRON_RUN_AS_NODE: undefined, GORA_RELEASE_CLI: cliBundle, GORA_RELEASES_DIR: root, GORA_RELEASE_KEY: key.privatePath, ...extra }
}

/** The real operator flow for a desktop build: desktop-release.sh publish. */
async function publishDesktop(buildNo: number, bytes: Buffer, over: { name?: string; product?: string; minServer?: string; channel?: string; unpinned?: boolean } = {}) {
  const dir = await tempDir("incoming")
  const file = join(dir, over.name ?? `Gora-${VERSION}-linux-x64.AppImage`)
  await writeFile(file, bytes)
  const args = [join(repo, "scripts/release/desktop-release.sh"), "publish", "--zip", file, "--version", VERSION, "--build", String(buildNo), "--channel", over.channel ?? "stable",
    "--product", over.product ?? "desktop-linux-x64", "--verify-file", file, "--notes-en", `build ${buildNo}`, "--notes-ru", `сборка ${buildNo}`, ...(over.minServer ? ["--min-server", over.minServer] : []), ...(over.unpinned === false ? [] : ["--allow-unpinned-key"])]
  return spawnSync("bash", args, { encoding: "utf8", env: releaseEnv(), cwd: repo })
}

async function api(path: string, init: { headers?: Record<string, string>; method?: string } = {}): Promise<Response> {
  return fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } })
}

beforeAll(async () => {
  work = await tempDir("e2e")
  root = join(work, "releases")
  await mkdir(root, { recursive: true })
  key = await makeKey("e2e-test-key")
  otherKey = await makeKey("e2e-other-key")

  // The CLI bundle (what build-cli.mjs makes) and the server bundle, built into the throwaway dir.
  cliBundle = join(work, "gora-release.cjs")
  await build({ entryPoints: [join(repo, "src/server/release-cli.ts")], outfile: cliBundle, bundle: true, platform: "node", target: "node20", format: "cjs", define: { GORA_RELEASE_CLI_MAIN: "true" }, logLevel: "error" })
  const serverBundle = join(work, "update-server.cjs")
  await build({
    entryPoints: [join(repo, "src/main/updater/__tests__/e2e/server-entry.ts")], outfile: serverBundle, bundle: true, platform: "node", target: "node22", format: "cjs", logLevel: "error", keepNames: true, external: ["cpu-features", "*.node"],
    // The same bundling choices as scripts/build-server.mjs (bundled ESM packages call createRequire(import.meta.url)).
    banner: { js: 'const __gora_import_meta_url = require("node:url").pathToFileURL(__filename).href;' },
    define: { "process.env.GORA_SERVER_VERSION": JSON.stringify(VERSION), "import.meta.url": "__gora_import_meta_url", "import.meta.env": "{}" },
    // Native modules and electron are stubbed out (nothing in this process can open a profile database); kv is in memory.
    plugins: [{
      name: "stubs",
      setup: (b) => {
        b.onResolve({ filter: /\?modulePath$/ }, (a) => ({ path: a.path, namespace: "stub" }))
        b.onResolve({ filter: /\/db\/kv$/ }, () => ({ path: join(repo, "src/main/updater/__tests__/e2e/kv-stub.ts") }))
        b.onResolve({ filter: /^(electron|better-sqlite3|node-pty)$/ }, (a) => ({ path: a.path, namespace: "stub" }))
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "module.exports = {}", loader: "js" }))
      },
    }],
  })
  child = spawn(process.execPath, [serverBundle], {
    env: { PATH: process.env.PATH, HOME: join(work, "home"), ELECTRON_RUN_AS_NODE: "1", E2E_ROOT: root, E2E_TOKEN: TOKEN, E2E_SERVER_VERSION: VERSION, GORA_RELEASE_PUBKEY: key.publicKey },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stderr = ""
  child.stderr!.on("data", (d: Buffer) => { stderr += d.toString() })
  base = await new Promise<string>((resolve, reject) => {
    let buffer = ""
    child.stdout!.on("data", (d: Buffer) => {
      buffer += d.toString()
      let nl: number
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        const parsed = JSON.parse(line) as { listening?: number; request?: string; range?: string | null; status?: number }
        if (parsed.listening) resolve(`http://127.0.0.1:${parsed.listening}`)
        else serverLog.push(parsed as (typeof serverLog)[number])
      }
    })
    child.on("exit", (code) => reject(new Error(`update server exited ${code}: ${stderr}`)))
    setTimeout(() => reject(new Error(`update server did not start: ${stderr}`)), 20_000)
  })
}, 60_000)

afterAll(() => { for (const u of updaters) u.stop(); child?.kill() })

const old = fakeApp(1000, "good")

async function makeUpdater(appImage: string, userData: string, over: Partial<UpdaterDeps> = {}, cut?: { after: number; armed: boolean }): Promise<Updater> {
  const deps: UpdaterDeps = {
    userData, platform: "linux", arch: "x64", isPackaged: true, serverMode: true, appVersion: VERSION, currentBuild: 1000, execPath: "/opt/gora/gora", appImagePath: appImage,
    pid: spawnSync("true").pid!, publicKeys: [key.publicKey],
    query: async (_path, input) => {
      const response = await api(`/trpc/updates.latest?input=${encodeURIComponent(JSON.stringify(input))}`)
      if (!response.ok) throw new Error(`updates.latest answered ${response.status}`)
      return ((await response.json()) as { result: { data: unknown } }).result.data
    },
    fetchResource: async (path, init) => {
      const response = await api(path, { ...(init?.headers ? { headers: init.headers } : {}), ...(init?.method ? { method: init.method } : {}) })
      if (!cut?.armed || response.status !== 200 || !path.endsWith(".AppImage")) return response
      cut.armed = false
      const reader = response.body!.getReader()
      let sent = 0
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read()
          if (done) { controller.close(); return }
          if (sent + value.byteLength > cut.after) {
            controller.enqueue(value.subarray(0, cut.after - sent))
            controller.error(new Error("connection reset by peer"))
            await reader.cancel().catch(() => {})
            return
          }
          sent += value.byteLength
          controller.enqueue(value)
        },
      })
      return new Response(body, { status: 200, headers: response.headers })
    },
    exec: async () => ({ stdout: "", stderr: "" }),
    spawnHelper: (command, args) => { spawnSync(command, args, { timeout: 60_000 }) },
    quit: () => {}, log: () => {}, freeBytes: async () => 1e12, intervalMs: 1e9, firstCheckDelayMs: 1e9, healthTimeoutMs: 60_000, stableMs: 10, helperWatch: false, selfTest: { seconds: 10 },
    ...over,
  }
  const u = new Updater(deps)
  updaters.push(u)
  return u
}

describe("update flow against a real server process", () => {
  it("refuses to publish with a key the apps do not pin, and publishes nothing", async () => {
    const r = await publishDesktop(1000, old, { unpinned: false })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toMatch(/refused: the signing key .* is not the key the desktop pins/)
    expect(existsSync(join(root, "desktop-linux-x64"))).toBe(false)
  }, 60_000)

  it("publishes builds with the release scripts: marker verified, signed, listed", async () => {
    const r = await publishDesktop(1000, old)
    expect(r.status, r.stderr + r.stdout).toBe(0)
    expect(r.stdout).toMatch(/marker|artifact is build 0\.0\.114\+1000/)
    expect(r.stdout).toContain("published desktop-linux-x64")
    // a build whose marker disagrees with --build is refused before anything is signed
    const wrong = await publishDesktop(2000, fakeApp(1999, "good"))
    expect(wrong.status).not.toBe(0)
    expect(wrong.stderr).toMatch(/expected 0\.0\.114\+2000/)
    const list = spawnSync("bash", [join(repo, "scripts/release/gora-release.sh"), "list", "--json"], { encoding: "utf8", env: releaseEnv() })
    expect(JSON.parse(list.stdout)).toMatchObject([{ product: "desktop-linux-x64", version: VERSION, build: 1000, verified: true }])
  }, 60_000)

  it("the server answers the running build with nothing newer; the app does not stage anything", async () => {
    const dir = await tempDir("host")
    const app = join(dir, "Gora.AppImage")
    await writeFile(app, old, { mode: 0o755 })
    const userData = await tempDir("userdata")
    const u = await makeUpdater(app, userData)
    const status = await u.check({ manual: true })
    expect(status.lastCheckResult).toBe("up-to-date")
    expect(status.available).toBeNull()
    expect(loadPersisted(userData).staged).toBeNull()
  }, 60_000)

  it("takes a newer build: interrupted download, Range resume, hash check, staging; installs through the helper after the self-test", async () => {
    const good = fakeApp(2000, "good")
    expect((await publishDesktop(2000, good)).status).toBe(0)
    // a fake APK of the same store must not disturb the desktop flow
    const apk = join(work, "Gora.apk")
    await writeFile(apk, Buffer.alloc(300_000, 9))
    const p = spawnSync("bash", [join(repo, "scripts/release/gora-release.sh"), "publish", "--product", "android-arm64", "--channel", "stable", "--version", "2.0.0", "--build", "77", "--min-server", VERSION, "--artifact", apk], { encoding: "utf8", env: releaseEnv() })
    expect(p.status, p.stderr).toBe(0)

    const dir = await tempDir("host")
    const app = join(dir, "Gora.AppImage")
    await writeFile(app, old, { mode: 0o755 })
    const userData = await tempDir("userdata")
    const cut = { after: 200_000, armed: true }
    const u = await makeUpdater(app, userData, {}, cut)

    // 1. the connection dies mid-download: a partial file stays, nothing is staged
    const first = await u.check({ manual: true })
    expect(first.lastCheckResult).toBe("unreachable")
    const stageDir = join(userData, "updates", "staging", `${VERSION}-2000`)
    const partial = (await stat(join(stageDir, "Gora-0.0.114-linux-x64.AppImage.part"))).size
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThanOrEqual(200_000)
    expect(loadPersisted(userData).staged).toBeNull()

    // 2. the next check resumes with Range from the partial size and verifies size and sha256
    serverLog.length = 0
    const second = await u.check({ manual: true })
    expect(second).toMatchObject({ lastCheckResult: "available", phase: "ready", available: { version: VERSION, build: 2000, notes: { en: "build 2000", ru: "сборка 2000" } } })
    const resumed = serverLog.find((l) => l.request.includes(`/updates/desktop-linux-x64/stable/${VERSION}-2000/`) && l.range)
    expect(resumed).toMatchObject({ range: `bytes=${partial}-`, status: 206 })
    const staged = loadPersisted(userData).staged!
    expect(await readFile(staged.payload)).toEqual(good)
    expect((await stat(staged.payload)).mode & 0o111).not.toBe(0)

    // 3. install: the helper script is generated, runs the new build in self-test mode, then swaps
    expect(u.install({ restartNow: true })).toBe(true)
    const helper = await readFile(join(userData, "updates", "helper", "install-helper.sh"), "utf8")
    expect(helper).toContain("GORA_UPDATE_SELFTEST")
    expect(helper).toContain(`gora-selftest ok ${VERSION}+2000`)
    expect(await readFile(app)).toEqual(good)
    expect(await readFile(rollbackPathFor(app))).toEqual(old)
    expect(await readFile(join(userData, "updates", "helper.log"), "utf8")).toMatch(/self-test passed[\s\S]*installed/)
    expect(loadPending(userData)).toMatchObject({ fromBuild: 1000, toBuild: 2000 })
    expect(existsSync(join(userData, "updates", "selftest.handshake"))).toBe(false)

    // 4. the new build starts but its window never loads: the app's own health check swaps back and blocks the build
    const rolled = vi.fn()
    const next = await makeUpdater(app, userData, { currentBuild: 2000, healthTimeoutMs: 40, quit: rolled })
    next.start()
    await vi.waitFor(() => expect(rolled).toHaveBeenCalled(), { timeout: 5000 })
    expect(await readFile(app)).toEqual(old)
    expect(loadPersisted(userData)).toMatchObject({ blockedBuilds: [2000] })
    expect(loadPersisted(userData).lastRollbackReason).toMatch(/window did not load/)

    // the blocked build is not offered again
    const again = await (await makeUpdater(app, userData)).check({ manual: true })
    expect(again.lastCheckResult).toBe("blocked")
    expect((await readdir(join(userData, "updates", "staging")).catch(() => [])).length).toBe(0)
  }, 120_000)

  it("a staged build that fails its self-test is never swapped in, and is blocked on the next start", async () => {
    expect((await publishDesktop(3000, fakeApp(3000, "broken"))).status).toBe(0)
    const dir = await tempDir("host")
    const app = join(dir, "Gora.AppImage")
    await writeFile(app, old, { mode: 0o755 })
    const userData = await tempDir("userdata")
    const u = await makeUpdater(app, userData)
    expect((await u.check({ manual: true })).available).toMatchObject({ build: 3000 })
    expect(u.install({ restartNow: false })).toBe(true)
    expect(await readFile(app)).toEqual(old)
    expect(existsSync(rollbackPathFor(app))).toBe(false)
    expect(existsSync(`${app}.incoming`)).toBe(false)
    expect(await readFile(join(userData, "updates", "helper.log"), "utf8")).toMatch(/self-test of the new build failed.*not installing/)

    const restarted = await makeUpdater(app, userData)
    restarted.start()
    expect(loadPending(userData)).toBeNull()
    expect(loadPersisted(userData).blockedBuilds).toEqual([3000])
    expect(restarted.getStatus().lastRollbackReason).toMatch(/self-test failed/)
    const status = await restarted.check({ manual: true })
    expect(status.lastCheckResult).toBe("blocked")
  }, 120_000)

  it("a release signed with a key the app does not pin is refused", async () => {
    const dir = await tempDir("host")
    const app = join(dir, "Gora.AppImage")
    await writeFile(app, old, { mode: 0o755 })
    const userData = await tempDir("userdata")
    const status = await (await makeUpdater(app, userData, { publicKeys: [otherKey.publicKey] })).check({ manual: true })
    expect(status.lastCheckResult).toBe("bad-signature")
    expect(loadPersisted(userData).staged).toBeNull()
  }, 60_000)

  it("a desktop build that needs a newer server is reported as «server too old», not hidden", async () => {
    const r = await publishDesktop(5000, Buffer.from(`MZ gora-build-marker=${VERSION}+5000 ${"x".repeat(2000)}`), { name: "Gora-Setup-0.0.114.exe", product: "desktop-win-x64", minServer: "9.9.9" })
    expect(r.status, r.stderr).toBe(0)
    const userData = await tempDir("userdata")
    const u = await makeUpdater("C:\\Gora\\Gora.exe", userData, { platform: "win32", arch: "x64", execPath: "C:\\Gora\\Gora.exe", appImagePath: undefined })
    const status = await u.check({ manual: true })
    expect(status.lastCheckResult).toBe("server-too-old")
    expect(status.available).toBeNull()
  }, 60_000)

  it("the phone's artifact is served from the same store with Range, behind the token", async () => {
    const latest = await api(`/trpc/updates.latest?input=${encodeURIComponent(JSON.stringify({ product: "android-arm64", currentVersion: "1.9.0", currentBuild: 1 }))}`)
    const answer = ((await latest.json()) as { result: { data: { status: string; release: { artifactPath: string; manifestText: string } } } }).result.data
    expect(answer.status).toBe("available")
    expect(JSON.parse(answer.release.manifestText)).toMatchObject({ product: "android-arm64", build: 77, artifact: "Gora.apk" })
    const part = await api(answer.release.artifactPath, { headers: { Range: "bytes=100000-" } })
    expect(part.status).toBe(206)
    expect((await part.arrayBuffer()).byteLength).toBe(200_000)
    expect((await fetch(`${base}${answer.release.artifactPath}`)).status).toBe(401)
  }, 60_000)

  it("set-latest says it only moves the pointer", () => {
    const r = spawnSync("bash", [join(repo, "scripts/release/gora-release.sh"), "set-latest", "--product", "desktop-linux-x64", "--channel", "stable", "--version", VERSION, "--build", "2000"], { encoding: "utf8", env: releaseEnv() })
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toMatch(/clients never downgrade/)
  }, 60_000)
})
