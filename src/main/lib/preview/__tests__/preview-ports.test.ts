import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseProcNetTcp, parseStatPpid, processLabel, scanListeningPorts, type PortScan, type ScannedProcess } from "../port-scan"
import { parsePublishedPorts, readPublishedPorts } from "../docker-ports"
import { PreviewPortReservedError, PreviewPorts, RESERVED_PREVIEW_PORTS, agentDockerPreviewFromEnv, reservedPortsFromEnv } from "../preview-ports"

const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
const tcpLine = (address: string, port: number, inode: string, state = "0A") =>
  `   0: ${address}:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000   999        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`

describe("procfs parsing", () => {
  it("reads LISTEN sockets with their address kind, skips other states", () => {
    const v4 = TCP_HEADER + tcpLine("00000000", 4820, "100") + tcpLine("0100007F", 36023, "101") + tcpLine("0B00007F", 33797, "102") + tcpLine("0500A8C0", 5000, "103") + tcpLine("0100007F", 3001, "104", "01")
    expect(parseProcNetTcp(v4, 4)).toEqual([
      { port: 4820, family: 4, address: "any", inode: "100" },
      { port: 36023, family: 4, address: "loopback", inode: "101" },
      { port: 33797, family: 4, address: "other", inode: "102" }, // 127.0.0.11, Docker's DNS: not via 127.0.0.1
      { port: 5000, family: 4, address: "other", inode: "103" },
    ])
    const v6 =
      TCP_HEADER +
      tcpLine("00000000000000000000000000000000", 3000, "200") +
      tcpLine("00000000000000000000000001000000", 5173, "201") +
      tcpLine("0000000000000000FFFF00000100007F", 8000, "202")
    expect(parseProcNetTcp(v6, 6).map((socket) => [socket.port, socket.family, socket.address])).toEqual([[3000, 6, "any"], [5173, 6, "loopback"], [8000, 4, "loopback"]])
  })

  it("parses the parent pid past a name with spaces and parentheses, and names processes", () => {
    expect(parseStatPpid("55280 (next-server (v1) S 55231 55196 53840 0 -1")).toBe(55231)
    expect(parseStatPpid("garbage")).toBeNull()
    expect(processLabel("next-server (v15.1.0)\0", "next-server (v1")).toBe("next-server (v15.1.0)")
    expect(processLabel("/usr/bin/node\0/app/node_modules/.bin/vite\0--port\0" + "5173\0", "node")).toBe("node vite")
    expect(processLabel("python3\0-m\0http.server\0" + "8000\0", "python3")).toBe("python3 http.server")
    expect(processLabel("", "bash")).toBe("bash")
  })

  it("is unsupported off Linux", async () => {
    expect((await scanListeningPorts("/proc", "darwin")).supported).toBe(false)
  })
})

describe("procfs scan", () => {
  let root: string
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("maps listening inodes to the processes holding them, with cwd and parent", async () => {
    root = mkdtempSync(join(tmpdir(), "gora-proc-"))
    mkdirSync(join(root, "net"))
    writeFileSync(join(root, "net", "tcp"), TCP_HEADER + tcpLine("00000000", 4820, "900"))
    writeFileSync(join(root, "net", "tcp6"), TCP_HEADER + tcpLine("00000000000000000000000000000000", 3000, "901"))
    const proc = (pid: number, ppid: number, cwd: string, cmdline: string, sockets: string[]) => {
      const dir = join(root, String(pid))
      mkdirSync(join(dir, "fd"), { recursive: true })
      writeFileSync(join(dir, "stat"), `${pid} (x) S ${ppid} 1 1 0`)
      writeFileSync(join(dir, "comm"), "x\n")
      writeFileSync(join(dir, "cmdline"), cmdline)
      symlinkSync(cwd, join(dir, "cwd"))
      sockets.forEach((inode, index) => symlinkSync(`socket:[${inode}]`, join(dir, "fd", String(index + 3))))
      symlinkSync("/dev/null", join(dir, "fd", "0"))
    }
    proc(7, 1, "/opt/gora", "gora-server\0", ["900"])
    proc(55280, 55231, "/srv/projects/app", "next-server (v15.1.0)\0", ["901", "555"])
    const scan = await scanListeningPorts(root, "linux")
    expect(scan.supported).toBe(true)
    expect(scan.owners.get("900")).toEqual([7])
    expect(scan.owners.get("901")).toEqual([55280])
    expect(scan.processes.get(55280)).toEqual({ pid: 55280, ppid: 55231, cwd: "/srv/projects/app", label: "next-server (v15.1.0)" })
  })
})

/** A fake scan: `[pid, ppid, cwd, label]` processes and `[port, family, address, ownerPid]` sockets. */
function fakeScan(processes: Array<[number, number, string | null, string]>, sockets: Array<[number, 4 | 6, "any" | "loopback" | "other", number]>): PortScan {
  const map = new Map<number, ScannedProcess>(processes.map(([pid, ppid, cwd, label]) => [pid, { pid, ppid, cwd, label }]))
  return {
    supported: true,
    processes: map,
    sockets: sockets.map(([port, family, address], index) => ({ port, family, address, inode: String(1000 + index) })),
    owners: new Map(sockets.map(([, , , pid], index) => [String(1000 + index), [pid]])),
  }
}

const SERVER = 7
function registry(scan: PortScan, manual: Record<string, number[]> = {}) {
  const store = { value: manual }
  const ports = new PreviewPorts({
    scan: async () => scan,
    roots: () => [
      { projectId: "helpdesk", path: "/srv/files/workspaces/Helpdesk" },
      { projectId: "helpdesk", path: "/srv/profile/home/.gora/worktrees/helpdesk/bad-river" },
      { projectId: "other", path: "/srv/files/workspaces/other" },
    ],
    manual: { read: () => structuredClone(store.value), write: (value) => (store.value = value) },
    selfPid: SERVER,
    reservedPorts: [9999],
  })
  return { ports, store }
}

describe("preview allow-list («только порты проекта»)", () => {
  const scan = fakeScan(
    [
      [SERVER, 1, "/opt/gora", "gora-server"],
      [9340, SERVER, "/srv/files/workspaces/Helpdesk", "kimi-code"], // an agent CLI: a direct child of the server
      [53840, SERVER, "/srv/files/workspaces/Helpdesk", "bash"], // a terminal shell
      [55196, 53840, "/srv/files/workspaces/Helpdesk", "npm run dev"],
      [55280, 55196, "/srv/files/workspaces/Helpdesk", "next-server (v15.1.0)"],
      [60001, 1, "/srv/profile/home/.gora/worktrees/helpdesk/bad-river/web", "node vite"], // backgrounded, re-parented to init
      [60002, 53840, "/tmp", "python3 http.server"], // cwd outside, parent shell inside the project
      [60003, 1, "/tmp", "node stray"], // nothing to do with a project
      [60004, 1, "/srv/files/workspaces/other", "node api"],
    ],
    [
      [4820, 4, "any", SERVER],
      [36023, 4, "loopback", SERVER],
      [3000, 6, "any", 55280],
      [5173, 6, "loopback", 60001],
      [8000, 4, "any", 60002],
      [7000, 4, "loopback", 60003],
      [4100, 4, "loopback", 9340],
      [4001, 4, "any", 60004],
      [5432, 4, "loopback", 55280],
    ],
  )

  it("detects ports of processes started from the project's terminals and agents, worktrees included", async () => {
    const { ports } = registry(scan)
    expect((await ports.detected()).map(({ port, projectId, label, host }) => ({ port, projectId, label, host }))).toEqual([
      { port: 3000, projectId: "helpdesk", label: "next-server (v15.1.0)", host: "::1" },
      { port: 4001, projectId: "other", label: "node api", host: "127.0.0.1" },
      { port: 5173, projectId: "helpdesk", label: "node vite", host: "::1" },
      { port: 8000, projectId: "helpdesk", label: "python3 http.server", host: "127.0.0.1" },
    ])
    expect((await ports.listForProject("helpdesk")).map((entry) => entry.port)).toEqual([3000, 5173, 8000])
  })

  it("allows a project port and connects where it listens", async () => {
    const { ports } = registry(scan)
    expect(await ports.decide(3000)).toMatchObject({ allowed: true, host: "::1" })
    expect(await ports.decide(8000)).toMatchObject({ allowed: true, host: "127.0.0.1" })
  })

  it("refuses 4820, the server's own listeners, reserved services, SSH and agent CLIs' sockets", async () => {
    const { ports } = registry(scan)
    expect(await ports.decide(4820)).toEqual({ allowed: false, reason: "reserved" })
    expect(await ports.decide(36023)).toEqual({ allowed: false, reason: "reserved" })
    expect(await ports.decide(5432)).toEqual({ allowed: false, reason: "reserved" })
    expect(await ports.decide(22)).toEqual({ allowed: false, reason: "reserved" })
    expect(await ports.decide(9999)).toEqual({ allowed: false, reason: "reserved" })
    expect(await ports.decide(4100)).toEqual({ allowed: false, reason: "not-project" })
  })

  it("refuses non-project ports unless the owner added them, and never lets 4820 or the server's ports be added", async () => {
    const { ports, store } = registry(scan)
    expect(await ports.decide(7000)).toEqual({ allowed: false, reason: "not-project" })
    expect(await ports.decide(6006)).toEqual({ allowed: false, reason: "not-project" })
    expect(ports.addManual("helpdesk", 7000)).toEqual([7000])
    expect(ports.addManual("helpdesk", 6006)).toEqual([6006, 7000])
    expect(await ports.decide(7000)).toMatchObject({ allowed: true, host: "127.0.0.1" })
    expect(await ports.decide(6006)).toMatchObject({ allowed: true, host: "127.0.0.1" })
    expect(await ports.listForProject("helpdesk")).toContainEqual({ port: 6006, detected: false, manual: true, listening: false, label: null })
    expect(() => ports.addManual("helpdesk", 4820)).toThrow(PreviewPortReservedError)
    expect(() => ports.addManual("helpdesk", 80)).toThrow(PreviewPortReservedError)
    // Added by hand before it was Gora's: still refused while the server (or an agent CLI) holds it.
    store.value = { helpdesk: [36023, 4100] }
    ports.invalidate()
    expect(await ports.decide(36023)).toEqual({ allowed: false, reason: "reserved" })
    expect(await ports.decide(4100)).toEqual({ allowed: false, reason: "reserved" })
    expect(ports.removeManual("helpdesk", 4100)).toEqual([36023])
    // A socket whose process cannot be read belongs to another user (a system service): never by hand either.
    const withForeign = fakeScan([[SERVER, 1, "/opt/gora", "gora-server"]], [[6100, 4, "loopback", SERVER]])
    withForeign.owners.delete("1000")
    const foreign = registry(withForeign, { helpdesk: [6100] })
    expect(await foreign.ports.decide(6100)).toEqual({ allowed: false, reason: "reserved" })
  })

  it("reads extra reserved ports from the environment", () => {
    expect(reservedPortsFromEnv("1234, 5678,x,70000")).toEqual([1234, 5678])
    expect(reservedPortsFromEnv(undefined)).toEqual([])
  })
})

describe.runIf(process.platform === "linux")("on this machine's real procfs", () => {
  it("detects a dev server a project shell started, and not this process's own listener", async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "gora-preview-project-")))
    // sh → node: the listener is a grandchild, like `npm run dev` in a Gora terminal.
    const script = "require('http').createServer((q,s)=>s.end('ok')).listen(0,'127.0.0.1',function(){console.log(this.address().port)})"
    const child = spawn("sh", ["-c", `"${process.execPath}" -e "${script}"; :`], { cwd: project, env: process.env, stdio: ["ignore", "pipe", "inherit"], detached: true })
    try {
      const port = await new Promise<number>((resolve, reject) => {
        child.stdout!.once("data", (data) => resolve(Number(String(data).trim())))
        child.once("error", reject)
      })
      const ports = new PreviewPorts({
        scan: () => scanListeningPorts(),
        roots: () => [{ projectId: "p1", path: project }],
        manual: { read: () => ({}), write: () => {} },
        selfPid: process.pid,
      })
      const detected = await ports.detected()
      expect(detected.find((entry) => entry.port === port)).toMatchObject({ projectId: "p1", host: "127.0.0.1" })
      expect(await ports.decide(port)).toMatchObject({ allowed: true, host: "127.0.0.1" })
    } finally {
      // The whole group: sh and the node under it.
      try {
        process.kill(-child.pid!, "SIGKILL")
      } catch {
        /* already gone */
      }
      child.stdout?.destroy()
      rmSync(project, { recursive: true, force: true })
    }
  })
})

describe("agents' Docker apps (GORA_AGENT_DOCKER_ADDR / _PORTS)", () => {
  const docker = { host: "172.21.0.1", min: 20000, max: 20999 }
  const scan = fakeScan([[SERVER, 1, "/opt/gora", "gora-server"]], [[4820, 4, "any", SERVER], [20500, 4, "loopback", SERVER]])
  const withDocker = (agentDocker: typeof docker | null, reserved: number[] = []) =>
    new PreviewPorts({
      scan: async () => scan,
      roots: () => [],
      manual: { read: () => ({}), write: () => {} },
      selfPid: SERVER,
      reservedPorts: reserved,
      agentDocker,
    })

  it("parses the range defensively; anything odd switches the feature off", () => {
    const env = (addr?: string, ports?: string) => agentDockerPreviewFromEnv({ GORA_AGENT_DOCKER_ADDR: addr, GORA_AGENT_DOCKER_PORTS: ports })
    expect(env("172.21.0.1", "20000-20999")).toEqual(docker)
    expect(env(" 172.21.0.1 ", " 20000 - 20999 ")).toEqual(docker)
    expect(env("172.21.0.1", "20100")).toEqual({ host: "172.21.0.1", min: 20100, max: 20100 })
    for (const ports of [undefined, "", "abc", "20999-20000", "80-90", "1000-2000", "20000-70000", "20000-", "-20000", "20000,20001", "20000-20999-3"]) {
      expect(env("172.21.0.1", ports), String(ports)).toBeNull()
    }
    for (const addr of ["127.0.0.1", "127.1.2.3", "0.0.0.0", "169.254.169.254", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "[::1]", "fd00::1", undefined, "", "not a host", "172.21.0.1:80", "example.com", "http://172.21.0.1"]) expect(env(addr, "20000-20999"), String(addr)).toBeNull()
  })

  it("allows in-range ports nothing listens on locally, to the Docker address", async () => {
    const ports = withDocker(docker)
    expect(await ports.decide(20000)).toMatchObject({ allowed: true, host: "172.21.0.1" })
    expect(await ports.decide(20999)).toMatchObject({ allowed: true, host: "172.21.0.1" })
  })

  it("refuses everything outside the range, and in-range ports that listen locally or are reserved", async () => {
    const ports = withDocker(docker, [20123])
    expect(await ports.decide(19999)).toEqual({ allowed: false, reason: "not-project" })
    expect(await ports.decide(21000)).toEqual({ allowed: false, reason: "not-project" })
    expect(await ports.decide(4820)).toEqual({ allowed: false, reason: "reserved" })
    expect(await ports.decide(20123)).toEqual({ allowed: false, reason: "reserved" }) // the server's own --listen port
    expect(await ports.decide(20500)).toEqual({ allowed: false, reason: "reserved" }) // held by the server process
    const wide = withDocker({ host: "172.21.0.1", min: 1024, max: 65535 })
    for (const port of RESERVED_PREVIEW_PORTS) expect(await wide.decide(port), String(port)).toEqual({ allowed: false, reason: "reserved" })
  })

  it("changes nothing without the setting", async () => {
    expect(await withDocker(null).decide(20000)).toEqual({ allowed: false, reason: "not-project" })
  })
})

describe("ports that a project's containers publish", () => {
  const container = (over: Record<string, unknown> = {}) => ({
    Names: ["/shop-db-1"],
    Labels: { "com.docker.compose.project": "shop", "com.docker.compose.project.working_dir": "/srv/projects/shop/.gora" },
    Mounts: [{ Source: "/var/volumes/data" }],
    Ports: [
      { IP: "0.0.0.0", PrivatePort: 5310, PublicPort: 20310, Type: "tcp" },
      { IP: "::", PrivatePort: 5310, PublicPort: 20310, Type: "tcp" },
      { PrivatePort: 5432, PublicPort: 20320, Type: "tcp" },
      { PrivatePort: 9000, Type: "tcp" },
      { PrivatePort: 53, PublicPort: 20353, Type: "udp" },
      { PrivatePort: 80, PublicPort: 8080, Type: "tcp" },
    ],
    ...over,
  })
  const registry = (containers: unknown[], { local = [] as number[], manual = {} as Record<string, number[]>, fail = false } = {}) => {
    const asked = { count: 0 }
    const ports = new PreviewPorts({
      scan: async (): Promise<PortScan> => ({ supported: true, sockets: local.map((port) => ({ port, family: 4, address: "any", inode: String(port) })), owners: new Map(), processes: new Map() }),
      roots: () => [
        { projectId: "shop", path: "/srv/projects/shop" },
        { projectId: "shop", path: "/srv/worktrees/task", chatId: "c1", chatName: "Корзина", createdAt: 5 },
        { projectId: "other", path: "/srv/projects/other" },
      ],
      manual: { read: () => manual, write: () => {} },
      selfPid: 1,
      agentDocker: { host: "172.21.0.1", min: 20000, max: 20999 },
      published: async () => { asked.count++; if (fail) throw new Error("no docker"); return parsePublishedPorts(containers) },
    })
    return { ports, asked }
  }

  it("lists them as running ports of that project only, without databases and ports outside the range", async () => {
    const { ports, asked } = registry([container()])
    expect(await ports.listForProject("shop")).toEqual([{ port: 20310, detected: true, manual: false, listening: true, label: "shop", role: "unknown" }])
    expect(await ports.listForProject("other")).toEqual([])
    expect(asked.count).toBe(1)
    expect(await ports.decide(20310)).toEqual({ allowed: true, host: "172.21.0.1", projectId: null })
  })

  it("goes by the mounted folder without a compose folder, and names the task whose copy runs it", async () => {
    const { ports } = registry([container({ Labels: {}, Mounts: [{ Source: "/var/volumes/data" }, { Source: "/srv/worktrees/task/web" }] })])
    expect(await ports.listForProject("shop")).toMatchObject([{ port: 20310, label: "shop-db-1", owner: { kind: "chat", chatId: "c1", title: "Корзина" } }])
  })

  it("shows a port added by hand as running when any container publishes it", async () => {
    const { ports } = registry([container({ Labels: {}, Mounts: [] })], { manual: { shop: [20310, 20400] } })
    expect((await ports.listForProject("shop")).map((entry) => [entry.port, entry.listening])).toEqual([[20310, true], [20400, false]])
  })

  it("leaves a port that listens locally to the scan, and survives a silent Docker", async () => {
    expect(await registry([container()], { local: [20310] }).ports.listForProject("shop")).toEqual([])
    expect(await registry([container()], { fail: true }).ports.listForProject("shop")).toEqual([])
    expect(await readPublishedPorts("unix:///nowhere/docker.sock")).toEqual([])
    expect(await readPublishedPorts(undefined)).toEqual([])
  })
})

describe("port owners and roles (what the phone's list shows)", () => {
  const MAIN = "/srv/files/workspaces/catalog"
  const WT = "/srv/profile/home/.gora/worktrees/catalog"
  const scan = fakeScan(
    [
      [SERVER, 1, "/opt/gora", "gora-server"],
      [101, 1, `${MAIN}/apps/api`, "node dist/main.js"], // the main folder's backend
      [102, 1, `${WT}/new-reef/apps/web`, "node vite"], // a task's page
      [103, 1, `${WT}/new-reef/apps/api`, "node server.js"], // the same task's backend
      [104, 1, `${WT}/old-bay`, "node vite"], // an older task, vite run from the copy's root
      [105, 50, "/tmp/chat-x/demo/apps/web", "node dev.js"], // a demo copy started by a task's shell
      [50, SERVER, `${WT}/old-bay`, "bash"],
      [106, 1, `${MAIN}`, "python3 app.py"], // nothing tells what it is
    ],
    [
      [3000, 4, "any", 101],
      [5385, 4, "loopback", 102],
      [6385, 4, "loopback", 103],
      [5386, 4, "loopback", 104],
      [5340, 4, "loopback", 105],
      [7001, 4, "loopback", 106],
    ],
  )
  const ports = new PreviewPorts({
    scan: async () => scan,
    roots: () => [
      { projectId: "catalog", path: MAIN },
      { projectId: "catalog", path: `${WT}/new-reef`, chatId: "c-new", chatName: "Оптовый магазин: API", createdAt: 200 },
      { projectId: "catalog", path: `${WT}/old-bay`, chatId: "c-old", chatName: "Витрина", createdAt: 100 },
    ],
    manual: { read: () => ({}), write: () => {} },
    selfPid: SERVER,
  })

  it("names the owner of every port: the main folder or the task whose copy runs it", async () => {
    const list = await ports.listForProject("catalog")
    const by = (port: number) => list.find((entry) => entry.port === port)!
    expect(by(3000).owner).toEqual({ kind: "main" })
    expect(by(5385).owner).toEqual({ kind: "chat", chatId: "c-new", title: "Оптовый магазин: API", createdAt: 200 })
    expect(by(6385).owner?.chatId).toBe("c-new")
    expect(by(5386).owner?.chatId).toBe("c-old")
    expect(by(5340).owner?.chatId).toBe("c-old") // a demo outside the copy, started from the task's shell
  })

  it("tells a page from a backend by the tool and the folder; unknown stays a page", async () => {
    const list = await ports.listForProject("catalog")
    const role = (port: number) => list.find((entry) => entry.port === port)!.role
    expect([role(3000), role(5385), role(6385), role(5386), role(5340), role(7001)]).toEqual(["api", "web", "api", "web", "web", "unknown"])
  })
})
