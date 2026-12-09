import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { buildHelper, buildUnixHelper, buildWindowsHelper, helperFileName, helperLaunch, psQuote, rollbackPathFor, shellQuote } from "../helper-script"
import { tempDir } from "./release-fixture"

const deadPid = () => spawnSync("true").pid!

async function setup() {
  const dir = await tempDir("helper")
  const current = join(dir, "Gora.AppImage")
  const payload = join(dir, "stage", "new.AppImage")
  await mkdir(join(dir, "stage"))
  await writeFile(current, "old")
  await writeFile(payload, "new")
  return { dir, current, payload, log: join(dir, "helper.log"), script: join(dir, "helper.sh") }
}

const plan = (s: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown> = {}) => ({
  platform: "linux" as const, kind: "install" as const, pid: deadPid(), current: s.current, payload: s.payload, stagingDir: join(s.dir, "stage"), relaunch: false, logPath: s.log, ...over,
})

async function run(s: Awaited<ReturnType<typeof setup>>, p: Parameters<typeof buildUnixHelper>[0]) {
  await writeFile(s.script, buildUnixHelper(p))
  return spawnSync("/bin/sh", [s.script], { encoding: "utf8" })
}

describe("unix helper", () => {
  it("swaps the payload in, keeps the old copy as rollback, removes staging", async () => {
    const s = await setup()
    expect((await run(s, plan(s))).status).toBe(0)
    expect(await readFile(s.current, "utf8")).toBe("new")
    expect(await readFile(rollbackPathFor(s.current), "utf8")).toBe("old")
    expect(existsSync(join(s.dir, "stage"))).toBe(false)
    expect(await readFile(s.log, "utf8")).toContain("installed")
  })
  it("replaces an older rollback copy", async () => {
    const s = await setup()
    await writeFile(rollbackPathFor(s.current), "ancient")
    await run(s, plan(s))
    expect(await readFile(rollbackPathFor(s.current), "utf8")).toBe("old")
  })
  it("leaves the installed app untouched when the payload is missing", async () => {
    const s = await setup()
    const r = await run(s, plan(s, { payload: join(s.dir, "missing") }))
    expect(r.status).toBe(1)
    expect(await readFile(s.current, "utf8")).toBe("old")
    expect(existsSync(`${s.current}.incoming`)).toBe(false)
  })
  it("rolls back to the previous copy", async () => {
    const s = await setup()
    await run(s, plan(s))
    expect((await run(s, plan(s, { kind: "rollback", payload: undefined, stagingDir: undefined }))).status).toBe(0)
    expect(await readFile(s.current, "utf8")).toBe("old")
    expect(existsSync(rollbackPathFor(s.current))).toBe(false)
  })
  it("rollback without a copy changes nothing", async () => {
    const s = await setup()
    const r = await run(s, plan(s, { kind: "rollback", payload: undefined }))
    expect(r.status).toBe(1)
    expect(await readFile(s.current, "utf8")).toBe("old")
  })
  it("waits for the app to exit", async () => {
    const s = await setup()
    const sleeper = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" })
    expect(Number(sleeper.stdout)).toBeGreaterThan(0)
    expect(buildUnixHelper(plan(s, { pid: 4242 }))).toContain("kill -0")
  })
  it("quotes hostile paths and passes shell syntax checks for every platform variant", async () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`)
    expect(psQuote("a'b")).toBe("'a''b'")
    const s = await setup()
    for (const platform of ["mac", "linux"] as const) for (const kind of ["install", "rollback"] as const) {
      await writeFile(s.script, buildHelper({ ...plan(s, { platform, kind, current: "/Applications/It's Gora.app", relaunch: true }) }))
      expect(spawnSync("/bin/sh", ["-n", s.script]).status).toBe(0)
    }
    expect(buildHelper(plan(s, { platform: "mac", relaunch: true }))).toContain('open "$CURRENT"')
    expect(buildHelper(plan(s, { platform: "mac" }))).toContain("codesign --verify --deep --strict")
  })
  it("names the helper per platform", () => {
    expect(helperFileName("windows", "install")).toBe("install-helper.ps1")
    expect(helperLaunch("mac", "/x/h.sh")).toEqual({ command: "/bin/sh", args: ["/x/h.sh"] })
    expect(helperLaunch("windows", "C:\\h.ps1").command).toBe("powershell.exe")
  })
  it("builds a Windows helper that runs the installer silently and relaunches", async () => {
    const s = await setup()
    const script = buildWindowsHelper(plan(s, { platform: "windows", payload: "C:\\u\\Gora Setup.exe", current: "C:\\Gora\\Gora.exe", relaunch: true }))
    expect(script).toContain("'/S'")
    expect(script).toContain("Start-Process -FilePath 'C:\\Gora\\Gora.exe'")
    expect(buildWindowsHelper(plan(s, { platform: "windows", kind: "rollback" }))).toContain("not supported")
  })
})

describe("pre-swap self-test of the staged app", () => {
  const OLD = "#!/bin/sh\nexit 0\n"
  const EXPECT = "gora-selftest ok 0.0.115+200"

  async function install(newApp: (hs: string) => string, over: { seconds?: number; expect?: string } = {}) {
    const s = await setup()
    const hs = join(s.dir, "selftest.handshake")
    const reason = join(s.dir, "reason")
    await writeFile(s.current, OLD)
    await chmod(s.current, 0o755)
    await writeFile(s.payload, newApp(hs))
    await chmod(s.payload, 0o755)
    await writeFile(s.script, buildUnixHelper({ ...plan(s), selfTest: { file: hs, expect: over.expect ?? EXPECT, reasonFile: reason, seconds: over.seconds ?? 5 } }))
    const result = spawnSync("/bin/sh", [s.script], { encoding: "utf8", timeout: 40_000 })
    return { s, result, hs, log: await readFile(s.log, "utf8").catch(() => ""), reasonText: await readFile(reason, "utf8").catch(() => null), current: await readFile(s.current, "utf8") }
  }

  it("installs a build that answers the self-test, and passes the handshake file in the environment", async () => {
    const r = await install((hs) => `#!/bin/sh\n[ "$GORA_UPDATE_SELFTEST" = '${hs}' ] && printf '${EXPECT}' > "$GORA_UPDATE_SELFTEST"\n`)
    expect(r.result.status).toBe(0)
    expect(r.current).toContain("GORA_UPDATE_SELFTEST")
    expect(existsSync(rollbackPathFor(r.s.current))).toBe(true)
    expect(r.log).toContain("self-test passed")
    expect(r.reasonText).toBeNull()
    expect(existsSync(r.hs)).toBe(false)
  })
  it("does not install a build that exits without answering", async () => {
    const r = await install(() => "#!/bin/sh\nexit 3\n")
    expect(r.result.status).toBe(1)
    expect(r.current).toBe(OLD)
    expect(existsSync(rollbackPathFor(r.s.current))).toBe(false)
    expect(existsSync(`${r.s.current}.incoming`)).toBe(false)
    expect(r.reasonText).toMatch(/self-test failed: the new build did not answer/)
  })
  it("kills a build that hangs and does not install it", async () => {
    const r = await install(() => "#!/bin/sh\nsleep 60\n", { seconds: 2 })
    expect(r.result.status).toBe(1)
    expect(r.current).toBe(OLD)
    expect(r.reasonText).toMatch(/did not answer within 2s/)
    expect(spawnSync("pgrep", ["-f", `${r.s.current}.incoming`]).status).not.toBe(0)
  }, 40_000)
  it("does not install a build that answers with another version or build", async () => {
    const r = await install(() => `#!/bin/sh\nprintf 'gora-selftest ok 0.0.115+199' > "$GORA_UPDATE_SELFTEST"\n`)
    expect(r.result.status).toBe(1)
    expect(r.current).toBe(OLD)
    expect(r.reasonText).toMatch(/unexpected answer/)
  })
  it("a stale handshake from an earlier run is not an answer", async () => {
    const s = await setup()
    const hs = join(s.dir, "selftest.handshake")
    await writeFile(hs, EXPECT)
    await writeFile(s.current, OLD)
    await chmod(s.current, 0o755)
    await writeFile(s.payload, "#!/bin/sh\nexit 0\n")
    await chmod(s.payload, 0o755)
    await writeFile(s.script, buildUnixHelper({ ...plan(s), selfTest: { file: hs, expect: EXPECT, reasonFile: join(s.dir, "reason"), seconds: 2 } }))
    expect(spawnSync("/bin/sh", [s.script], { encoding: "utf8" }).status).toBe(1)
    expect(await readFile(s.current, "utf8")).toBe(OLD)
  })
  it("syntax-checks the macOS script, which finds the executable from Info.plist, and runs the test before the swap", async () => {
    const s = await setup()
    const selfTest = { file: "/u/it's/selftest.handshake", expect: EXPECT, reasonFile: "/u/reason" }
    for (const platform of ["mac", "linux"] as const) {
      const script = buildUnixHelper(plan(s, { platform, relaunch: true, current: "/Applications/It's Gora.app", selfTest }))
      await writeFile(s.script, script)
      expect(spawnSync("/bin/sh", ["-n", s.script]).status).toBe(0)
      expect(script.indexOf("GORA_UPDATE_SELFTEST")).toBeLessThan(script.indexOf('mv "$CURRENT" "$ROLLBACK"'))
    }
    expect(buildUnixHelper(plan(s, { platform: "mac", selfTest }))).toContain("CFBundleExecutable")
    expect(buildUnixHelper(plan(s, { kind: "rollback", payload: undefined, selfTest }))).not.toContain("GORA_UPDATE_SELFTEST")
    expect(buildWindowsHelper(plan(s, { platform: "windows", selfTest }))).not.toContain("SELFTEST")
  })
})

describe("the watch after a relaunching install (the helper owns the safety net)", () => {
  const OLD = "#!/bin/sh\nexit 0\n"

  async function install(newApp: (paths: { pending: string; quit: string }) => string, watch: Record<string, number> = {}) {
    const s = await setup()
    const pending = join(s.dir, "install-pending.json")
    const quit = join(s.dir, "clean-quit")
    const reason = join(s.dir, "reason")
    await writeFile(s.current, OLD)
    await chmod(s.current, 0o755)
    await writeFile(s.payload, newApp({ pending, quit }))
    await chmod(s.payload, 0o755)
    await writeFile(pending, '{\n  "attempts": 0\n}')
    const script = buildUnixHelper({
      ...plan(s, { relaunch: true }),
      watch: { pendingFile: pending, quitFile: quit, reasonFile: reason, initialDelaySeconds: 1, graceSeconds: 2, startSeconds: 3, deadlineSeconds: 5, ...watch },
    })
    await writeFile(s.script, script)
    const result = spawnSync("/bin/sh", [s.script], { encoding: "utf8", timeout: 40_000 })
    const log = await readFile(s.log, "utf8").catch(() => "")
    const reasonText = await readFile(reason, "utf8").catch(() => null)
    return { s, result, log, reasonText, current: await readFile(s.current, "utf8"), rollbackLeft: existsSync(rollbackPathFor(s.current)), pendingLeft: existsSync(pending) }
  }

  it("swaps back when the new build dies before it runs any updater code", async () => {
    const r = await install(() => "#!/bin/sh\nexit 1\n")
    expect(r.result.status).toBe(0)
    expect(r.current).toBe(OLD)
    expect(r.rollbackLeft).toBe(false)
    expect(r.reasonText).toMatch(/exited before it confirmed/)
    expect(r.log).toContain("rolled back to the previous app")
    expect(r.pendingLeft).toBe(true)
  }, 40_000)

  it("kills a build that hangs without ever recording a start, then swaps back", async () => {
    const r = await install(() => "#!/bin/sh\nsleep 60\n")
    expect(r.result.status).toBe(0)
    expect(r.current).toBe(OLD)
    expect(r.reasonText).toMatch(/never recorded a start/)
    expect(spawnSync("pgrep", ["-f", r.s.current]).status).not.toBe(0)
  }, 40_000)

  it("swaps back a build that starts but is never confirmed in time", async () => {
    const r = await install(({ pending }) => `#!/bin/sh\nprintf '{"attempts": 1}' > '${pending}'\nsleep 60\n`)
    expect(r.result.status).toBe(0)
    expect(r.current).toBe(OLD)
    expect(r.reasonText).toMatch(/not confirmed healthy within 5s/)
  }, 40_000)

  it("leaves a healthy build alone once the app settles the install", async () => {
    const r = await install(({ pending }) => `#!/bin/sh\nprintf '{"attempts": 1}' > '${pending}'\nsleep 1\nrm -f '${pending}'\nsleep 3\n`)
    expect(r.result.status).toBe(0)
    expect(r.current).toContain("rm -f")
    expect(r.rollbackLeft).toBe(true)
    expect(r.reasonText).toBeNull()
    expect(r.log).toContain("install settled")
  }, 40_000)

  it("does not treat a normal quit before confirmation as a crash", async () => {
    const r = await install(({ pending, quit }) => `#!/bin/sh\nprintf '{"attempts": 1}' > '${pending}'\ntouch '${quit}'\nexit 0\n`)
    expect(r.result.status).toBe(0)
    expect(r.current).toContain("touch")
    expect(r.reasonText).toBeNull()
    expect(r.pendingLeft).toBe(true)
    expect(r.log).toContain("quit normally")
  }, 40_000)

  it("only watches an install that relaunches, and never on Windows", async () => {
    const s = await setup()
    const watch = { pendingFile: "/p", quitFile: "/q", reasonFile: "/r" }
    expect(buildUnixHelper(plan(s, { relaunch: false, watch }))).not.toContain("watch the new build")
    expect(buildUnixHelper(plan(s, { relaunch: true, watch }))).toContain("watch the new build")
    expect(buildUnixHelper(plan(s, { relaunch: true }))).not.toContain("watch the new build")
    expect(buildWindowsHelper(plan(s, { platform: "windows", relaunch: true, watch }))).not.toContain("rollback_now")
  })

  it("syntax-checks the macOS and Linux watch scripts and checks the designated requirement right before the swap", async () => {
    const s = await setup()
    const watch = { pendingFile: "/p q/x.json", quitFile: "/q", reasonFile: "/r" }
    for (const platform of ["mac", "linux"] as const) {
      const script = buildUnixHelper(plan(s, { platform, relaunch: true, current: "/Applications/It's Gora.app", watch }))
      await writeFile(s.script, script)
      expect(spawnSync("/bin/sh", ["-n", s.script]).status).toBe(0)
    }
    const mac = buildUnixHelper(plan(s, { platform: "mac", relaunch: true, watch }))
    expect(mac).toContain("pgrep -f --")
    expect(mac).toContain("designated requirement differs")
    expect(mac).toContain("codesign -d -r-")
    expect(mac.indexOf("designated requirement differs")).toBeLessThan(mac.indexOf('mv "$CURRENT" "$ROLLBACK"'))
  })

  it("an ad-hoc install (the public GitHub builds) checks the ad-hoc seal, Team ID and identifier instead of the cdhash requirement", async () => {
    const s = await setup()
    const adhoc = buildUnixHelper(plan(s, { platform: "mac", adhoc: true, current: "/Applications/It's Gora.app" }))
    await writeFile(s.script, adhoc)
    expect(spawnSync("/bin/sh", ["-n", s.script]).status).toBe(0)
    expect(adhoc).toContain("Signature=adhoc")
    expect(adhoc).toContain("TeamIdentifier")
    expect(adhoc).not.toContain("designated =>")
    expect(adhoc.indexOf("Signature=adhoc")).toBeLessThan(adhoc.indexOf('mv "$CURRENT" "$ROLLBACK"'))
    // Without the flag the strict requirement comparison stays.
    expect(buildUnixHelper(plan(s, { platform: "mac" }))).toContain("designated =>")
    expect(buildUnixHelper(plan(s, { platform: "mac" }))).not.toContain("Signature=adhoc")
  })
})

