import { mkdtemp, mkdir, readdir, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MobileError, QUEUED_KEEP_MS, classifyRunFailure, createMobileService, mobileConfig, type MobileServiceDeps, type SlotGrant } from "../service"
import { containerNameFor } from "../run-args"

interface Harness {
  service: ReturnType<typeof createMobileService>
  calls: string[][]
  profile: string
  clock: { t: number }
  slots: { held: Set<string>; granted: boolean; released: string[]; renewed: string[]; acquired: number }
  docker: { running: Set<string>; imageOk: boolean; runError: string | null; labels: string[]; rootless: boolean; rmFails: boolean; runDelayMs: number; networks: Set<string> }
  setStatus(key: string, status: object): Promise<void>
}

const ENV = { DOCKER_HOST: "unix:///tmp", GORA_AGENT_DOCKER_ADDR: "172.21.0.1", GORA_AGENT_DOCKER_PORTS: "20000-20999", GORA_MOBILE_MIN_FREE_GB: "0" }
let dirs: string[] = []

async function harness(overAll: Partial<MobileServiceDeps> & { env?: Record<string, string> } = {}): Promise<Harness> {
  const { env: extraEnv, ...over } = overAll
  const profile = await mkdtemp(join(tmpdir(), "mp-"))
  dirs.push(profile)
  const calls: string[][] = []
  const clock = { t: 1_000_000 }
  const slots = { held: new Set<string>(), granted: true, released: [] as string[], renewed: [] as string[], acquired: 0 }
  const docker = { running: new Set<string>(), imageOk: true, runError: null as string | null, labels: [] as string[], rootless: true, rmFails: false, runDelayMs: 0, networks: new Set<string>() }
  const exec: MobileServiceDeps["exec"] = async (args) => {
    calls.push(args)
    const [cmd, ...rest] = args
    if (cmd === "image") { if (!docker.imageOk) throw new Error("Error: No such image"); return { stdout: "[]", stderr: "" } }
    if (cmd === "info") return { stdout: docker.rootless ? '["name=seccomp,profile=builtin","name=rootless"]' : '["name=seccomp,profile=builtin"]', stderr: "" }
    if (cmd === "network") {
      if (rest[0] === "inspect") { if (!docker.networks.has(rest.at(-1)!)) throw new Error("No such network"); return { stdout: "[]", stderr: "" } }
      docker.networks.add(rest.at(-1)!)
      return { stdout: "id", stderr: "" }
    }
    if (cmd === "run") {
      if (docker.runDelayMs) await new Promise((r) => setTimeout(r, docker.runDelayMs))
      if (docker.runError) throw new Error(docker.runError)
      const name = args[args.indexOf("--name") + 1]!
      docker.running.add(name)
      return { stdout: "abc123\n", stderr: "" }
    }
    if (cmd === "rm") { if (docker.rmFails) throw new Error("daemon busy"); docker.running.delete(rest.at(-1)!); return { stdout: "", stderr: "" } }
    if (cmd === "stop") { docker.running.delete(rest.at(-1)!); return { stdout: "", stderr: "" } }
    if (cmd === "inspect") {
      const name = rest.at(-1)!
      if (rest.includes("{{.State.Running}}")) { if (!docker.running.has(name)) throw new Error("No such object"); return { stdout: "true", stderr: "" } }
      return { stdout: `${JSON.stringify({ "gora.mobile-project": "proj-9", "gora.mobile-port": "20850", "gora.mobile-profile": "phone" })}|true`, stderr: "" }
    }
    if (cmd === "ps") {
      if (args.includes("--filter")) return { stdout: docker.labels.join("\n"), stderr: "" }
      return { stdout: "", stderr: "" }
    }
    if (cmd === "logs") return { stdout: "emulator log tail", stderr: "" }
    if (cmd === "exec") return { stdout: args.includes("getprop") ? "1" : "", stderr: "" }
    return { stdout: "", stderr: "" }
  }
  const service = createMobileService({
    exec,
    env: { ...ENV, ...(extraEnv ?? {}) },
    profileDir: profile,
    now: () => clock.t,
    sleep: async () => { clock.t += 100; await new Promise((r) => setTimeout(r, 1)) },
    ramAvailable: async () => 100 * 1024 ** 3,
    slots: {
      acquire: (): SlotGrant => { slots.acquired += 1; slots.held.add("slot1"); return slots.granted ? { granted: true, id: "slot1", position: null } : { granted: false, id: "slot1", position: 2 } },
      poll: (): SlotGrant | null => (slots.granted ? { granted: true, id: "slot1", position: null } : { granted: false, id: "slot1", position: 2 }),
      release: (id) => { slots.released.push(id) },
      renew: (id) => { slots.renewed.push(id) },
    },
    pathExists: async () => true,
    writeEntryFiles: async (dir) => { await writeFile(join(dir, "entry.py"), "x"); await writeFile(join(dir, "index.html"), "y") },
    pollMs: 0,
    ...over,
  })
  const setStatus = async (key: string, status: object) => {
    const base = join(profile, "mobile-preview")
    const folder = (await readdir(base).catch(() => [] as string[])).find((name) => name.startsWith(`${key}-`)) ?? `${key}-0000000000`
    const dir = join(base, folder, "state")
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "status.json"), JSON.stringify(status))
  }
  return { service, calls, profile, clock, slots, docker, setStatus }
}

beforeEach(() => { dirs = [] })
afterEach(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }) })

const idle = () => new Promise((r) => setTimeout(r, 20))

describe("start", () => {
  it("runs the container, takes a slot, and becomes ready when the device says so", async () => {
    const h = await harness()
    const status = await h.service.start("proj-1")
    expect(status.phase).toBe("starting")
    expect(status.port).toBeGreaterThanOrEqual(20800)
    expect(status.port).toBeLessThanOrEqual(20899)
    expect(h.slots.acquired).toBe(1)
    const run = h.calls.find((c) => c[0] === "run")!
    expect(run).toContain("--device")
    expect(run).toContain(`${ENV.GORA_AGENT_DOCKER_ADDR}:${status.port}:6080`)
    // entry files were written for the container
    const folder = (await readdir(join(h.profile, "mobile-preview")))[0]!
    expect(folder).toMatch(/^proj-1-[0-9a-f]{10}$/)
    expect(await readFile(join(h.profile, "mobile-preview", folder, "gm", "entry.py"), "utf8")).toBe("x")
    // the stream secret goes to the entry folder, not into the docker argv or a label
    const token = (await readFile(join(h.profile, "mobile-preview", folder, "gm", "token"), "utf8")).trim()
    expect(token).toMatch(/^[0-9a-f]{48}$/)
    expect(run.join(" ")).not.toContain(token)
    expect(status.streamToken).toBe(token)
    expect(run).toContain("--network")
    expect(run).toContain("--read-only")
    await h.setStatus("proj-1", { state: "booting" })
    await idle()
    expect(h.service.status("proj-1").phase).toBe("booting")
    await h.setStatus("proj-1", { state: "ready" })
    expect((await h.service.waitReady("proj-1", 60_000)).phase).toBe("ready")
  })

  it("is idempotent for a running device and replaces it when the profile changes", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    await h.service.start("proj-1")
    expect(h.calls.filter((c) => c[0] === "run")).toHaveLength(1)
    await h.service.start("proj-1", { profile: "tablet" })
    expect(h.calls.filter((c) => c[0] === "run")).toHaveLength(2)
    expect(h.service.status("proj-1").profile).toBe("tablet")
  })

  it("refuses when the agent Docker is not configured; a missing image or SDK answers NOT_INSTALLED (Settings installs it)", async () => {
    await expect((await harness({ env: { DOCKER_HOST: "" } })).service.start("p")).rejects.toMatchObject({ code: "NO_DOCKER" })
    const noImage = await harness()
    noImage.docker.imageOk = false
    await expect(noImage.service.start("p")).rejects.toMatchObject({ code: "NOT_INSTALLED" })
    await expect((await harness({ pathExists: async () => false })).service.start("p")).rejects.toMatchObject({ code: "NOT_INSTALLED" })
    await expect((await harness({ env: { GORA_MOBILE_DISABLED: "1" } })).service.start("p")).rejects.toMatchObject({ code: "NO_DOCKER" })
  })

  it("explains a missing /dev/kvm", async () => {
    const h = await harness()
    h.docker.runError = "docker: Error response from daemon: error gathering device information while adding custom device \"/dev/kvm\": permission denied"
    await expect(h.service.start("p")).rejects.toMatchObject({ code: "NO_KVM" })
    expect(h.slots.released).toContain("slot1")
    expect(classifyRunFailure("no such file /dev/kvm")).toBe("NO_KVM")
  })

  it("keeps a device cap and the memory margin", async () => {
    const h = await harness({ env: { GORA_MOBILE_MAX_DEVICES: "1" } })
    await h.service.start("a")
    await expect(h.service.start("b")).rejects.toMatchObject({ code: "DEVICE_CAP" })
    const low = await harness({ ramAvailable: async () => 4 * 1024 ** 3, env: { GORA_MOBILE_MIN_FREE_GB: "8" } })
    await expect(low.service.start("a")).rejects.toMatchObject({ code: "NO_RAM" })
  })

  it("waits in the heavy-job queue and keeps the place when it is not granted", async () => {
    const h = await harness()
    h.slots.granted = false
    const error = await h.service.start("p").catch((e) => e)
    expect(error).toBeInstanceOf(MobileError)
    expect(error.code).toBe("QUEUED")
    expect(error.extra.position).toBe(2)
    expect(h.slots.released).toEqual([])
    expect(h.calls.some((c) => c[0] === "run")).toBe(false)
    // Nobody asks again: the place (which the queue may have granted by now) is given back.
    h.clock.t += QUEUED_KEEP_MS + 1
    await h.service.tick()
    expect(h.slots.released).toEqual(["slot1"])
  })

  it("fails the device when the container reports a failure, and releases the slot", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    await h.setStatus("proj-1", { state: "failed", code: "NO_KVM", message: "x" })
    const status = await h.service.waitReady("proj-1", 60_000)
    expect(status.phase).toBe("failed")
    expect(status.error?.code).toBe("NO_KVM")
    expect(status.port).toBeNull()
    expect(h.slots.released).toContain("slot1")
    // a failed device does not count against the cap and can be started again
    expect(h.service.status("proj-1").limits.running).toBe(0)
  })

  it("fails when the container dies while booting", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    h.docker.running.clear()
    const status = await h.service.waitReady("proj-1", 60_000)
    expect(status.phase).toBe("failed")
    expect(status.error?.code).toBe("BOOT_FAILED")
    expect(status.error?.message).toContain("emulator log tail")
  })
})

async function writeAdoptable(h: Harness, key: string) {
  const folder = join(h.profile, "mobile-preview", `${key}-${createHash("sha256").update(key).digest("hex").slice(0, 10)}`, "gm")
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, "token"), "t".repeat(48))
}

describe("races, failures and the runtime", () => {
  it("lets only one of two simultaneous starts take the last place, with different ports", async () => {
    const h = await harness({ env: { GORA_MOBILE_MAX_DEVICES: "1" } })
    h.docker.runDelayMs = 15
    const results = await Promise.allSettled([h.service.start("a"), h.service.start("b")])
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason.code)).toEqual(["DEVICE_CAP"])
    expect(h.calls.filter((c) => c[0] === "run")).toHaveLength(1)
  })

  it("gives two simultaneous starts two different ports", async () => {
    const h = await harness({ env: { GORA_MOBILE_MAX_DEVICES: "2" } })
    h.docker.runDelayMs = 15
    const [a, b] = await Promise.all([h.service.start("a"), h.service.start("b")])
    expect(a.port).not.toBe(b.port)
    expect(h.slots.acquired).toBe(2)
  })

  it("removes the container of a device that failed to boot and stops counting it", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    expect(h.docker.running.size).toBe(1)
    await h.setStatus("proj-1", { state: "failed", code: "PROCESS_EXITED", message: "x" })
    await h.service.waitReady("proj-1", 60_000)
    await idle()
    expect(h.docker.running.size).toBe(0)
    expect(h.service.status("proj-1").limits.running).toBe(0)
  })

  it("keeps counting a failed device whose container could not be removed, and retries on the next tick", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    h.docker.rmFails = true
    await h.setStatus("proj-1", { state: "failed", code: "PROCESS_EXITED", message: "x" })
    await h.service.waitReady("proj-1", 60_000)
    await idle()
    expect(h.docker.running.size).toBe(1)
    expect(h.service.status("proj-1").limits.running).toBe(1)
    h.docker.rmFails = false
    await h.service.tick()
    expect(h.docker.running.size).toBe(0)
    expect(h.service.status("proj-1").limits.running).toBe(0)
  })

  it("removes the container of a device that died after it was ready", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    await h.setStatus("proj-1", { state: "ready" })
    await h.service.waitReady("proj-1", 60_000)
    h.docker.running.clear()
    h.docker.running.add(containerNameFor("proj-1"))
    h.docker.running.delete(containerNameFor("proj-1"))
    await h.service.tick()
    expect(h.service.status("proj-1").phase).toBe("failed")
    expect(h.service.status("proj-1").streamToken).toBeNull()
  })

  it("refuses a daemon that is not rootless unless a test allows it with a non-root user", async () => {
    const root = await harness()
    root.docker.rootless = false
    await expect(root.service.start("p")).rejects.toMatchObject({ code: "NO_DOCKER" })
    const asRoot = await harness({ env: { GORA_MOBILE_ALLOW_ROOT_DAEMON: "1" } })
    asRoot.docker.rootless = false
    await expect(asRoot.service.start("p")).rejects.toMatchObject({ code: "NO_DOCKER" })
    const ok = await harness({ env: { GORA_MOBILE_ALLOW_ROOT_DAEMON: "1", GORA_MOBILE_USER: "999:995" } })
    ok.docker.rootless = false
    await ok.service.start("p")
    expect(ok.calls.find((c) => c[0] === "run")).toContain("999:995")
  })

  it("runs as container root only on the verified rootless daemon, and creates the isolated network once", async () => {
    const h = await harness()
    await h.service.start("a")
    expect(h.calls.find((c) => c[0] === "run")).toEqual(expect.arrayContaining(["--user", "0:0", "--network", "gora-mobile"]))
    const create = h.calls.find((c) => c[0] === "network" && c[1] === "create")!
    expect(create).toContain("com.docker.network.bridge.enable_icc=false")
    await h.service.start("b")
    expect(h.calls.filter((c) => c[0] === "network" && c[1] === "create")).toHaveLength(1)
  })

  it("does not let two project keys that sanitise alike share a state folder", async () => {
    const h = await harness()
    await h.service.start("a/b")
    await h.service.start("a_b")
    expect((await readdir(join(h.profile, "mobile-preview"))).sort()).toHaveLength(2)
  })
})

describe("stop, idle and adopt", () => {
  it("stops the container and gives the slot back", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    const off = await h.service.stop("proj-1")
    expect(off.phase).toBe("off")
    expect(h.docker.running.size).toBe(0)
    expect(h.slots.released).toContain("slot1")
  })

  it("stops an idle device and says why; a viewer keeps it alive", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    await h.setStatus("proj-1", { state: "ready" })
    await h.service.waitReady("proj-1", 60_000)
    h.clock.t += 10 * 60_000
    h.service.viewing("proj-1")
    h.clock.t += 10 * 60_000
    expect(await h.service.tick()).toEqual([])
    expect(h.slots.renewed).toEqual(["slot1"])
    h.clock.t += 20 * 60_000
    expect(await h.service.tick()).toEqual(["proj-1"])
    const status = h.service.status("proj-1")
    expect(status.phase).toBe("off")
    expect(status.stoppedBecause).toBe("idle")
    expect(h.docker.running.size).toBe(0)
    await h.service.start("proj-1")
    expect(h.service.status("proj-1").stoppedBecause).toBeNull()
  })

  it("adopts a device container that outlived a server restart", async () => {
    const h = await harness()
    h.docker.labels = [`${containerNameFor("proj-9")}\tid1`]
    h.docker.running.add(containerNameFor("proj-9"))
    await writeAdoptable(h, "proj-9")
    expect(await h.service.adopt()).toBe(1)
    expect(h.service.status("proj-9").port).toBe(20850)
    // the stream secret comes back from the entry folder, and the adopted device holds a heavy-job slot again
    expect(h.service.status("proj-9").streamToken).toBe("t".repeat(48))
    expect(h.slots.acquired).toBe(1)
  })

  it("does not keep an adopted device the queue grants no place, or one without a stream secret", async () => {
    const h = await harness()
    h.docker.labels = [`${containerNameFor("proj-9")}\tid1`]
    h.docker.running.add(containerNameFor("proj-9"))
    await writeAdoptable(h, "proj-9")
    h.slots.granted = false
    expect(await h.service.adopt()).toBe(0)
    expect(h.docker.running.size).toBe(0)
    const none = await harness()
    none.docker.labels = [`${containerNameFor("proj-9")}\tid1`]
    none.docker.running.add(containerNameFor("proj-9"))
    expect(await none.service.adopt()).toBe(0)
    expect(none.docker.running.size).toBe(0)
  })

  it("stops a device at its lifetime cap even while somebody keeps watching it", async () => {
    const h = await harness()
    await h.service.start("proj-1")
    await h.setStatus("proj-1", { state: "ready" })
    await h.service.waitReady("proj-1", 60_000)
    for (let i = 0; i < 13; i += 1) { h.clock.t += 14 * 60_000; h.service.viewing("proj-1"); await h.service.tick() }
    expect(h.service.status("proj-1").phase).toBe("off")
    expect(h.service.status("proj-1").stoppedBecause).toBe("lifetime")
    expect(h.docker.running.size).toBe(0)
  })
})

describe("control", () => {
  async function ready(h: Harness) {
    await h.service.start("proj-1")
    await h.setStatus("proj-1", { state: "ready" })
    await h.service.waitReady("proj-1", 60_000)
  }

  it("refuses control while it is off or still starting", async () => {
    const h = await harness()
    await expect(h.service.key("proj-1", "home")).rejects.toMatchObject({ code: "NOT_RUNNING" })
    await h.service.start("proj-1")
    await expect(h.service.key("proj-1", "home")).rejects.toMatchObject({ code: "NOT_READY" })
  })

  it("taps by ref after a snapshot, and refuses an unknown ref", async () => {
    const dump = `<node text="OK" class="android.widget.Button" clickable="true" bounds="[0,0][100,50]" />`
    const h = await harness({
      exec: async (args) => {
        if (args.includes("uiautomator") || args.includes("cat")) return { stdout: args.includes("cat") ? dump : "", stderr: "" }
        if (args.includes("getprop")) return { stdout: "1", stderr: "" }
        if (args[0] === "info") return { stdout: '["name=rootless"]', stderr: "" }
        if (args[0] === "image") return { stdout: "[]", stderr: "" }
        if (args[0] === "run") return { stdout: "id", stderr: "" }
        if (args[0] === "inspect") return { stdout: "true", stderr: "" }
        if (args[0] === "ps") return { stdout: "", stderr: "" }
        return { stdout: "", stderr: "" }
      },
    })
    await ready(h)
    await expect(h.service.tap("proj-1", { ref: "ref_1" })).rejects.toMatchObject({ code: "BAD_INPUT" })
    expect(await h.service.snapshot("proj-1")).toEqual(['ref_1 button "OK" @50,25 [tap]'])
    expect(await h.service.tap("proj-1", { ref: "ref_1" })).toEqual({ x: 50, y: 25 })
    await expect(h.service.tap("proj-1", {})).rejects.toMatchObject({ code: "BAD_INPUT" })
  })

  it("rotation follows what the screen really did", async () => {
    const h = await harness()
    await ready(h)
    expect(h.service.screenSize("proj-1")).toEqual({ width: 720, height: 1440 })
    // the fake phone reports SurfaceOrientation 0: the screen did not turn, so the status does not claim it did
    expect(await h.service.rotate("proj-1")).toBe(false)
    expect(h.service.screenSize("proj-1")).toEqual({ width: 720, height: 1440 })
  })
})

describe("mobileConfig", () => {
  it("has safe defaults and clamps the numbers", () => {
    const c = mobileConfig({})
    expect(c.maxDevices).toBe(2)
    expect(c.idleMs).toBe(15 * 60_000)
    expect(c.user).toBe("")
    expect(c.allowRootDaemon).toBe(false)
    expect(c.lifetimeMs).toBe(180 * 60_000)
    expect(mobileConfig({ GORA_MOBILE_MAX_DEVICES: "99", GORA_MOBILE_IDLE_MINUTES: "0" }).maxDevices).toBe(8)
    expect(mobileConfig({ GORA_MOBILE_GROUP_ADD: "104, ;rm" }).groupAdd).toEqual(["104"])
  })
})
