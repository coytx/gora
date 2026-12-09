import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ServiceLedger, parseGroupMembers, parseIdentity, type ProcessIdentity, type ServiceLedgerEntry } from "../service-ledger"

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
async function file() { const dir = await mkdtemp(join(tmpdir(), "gora-ledger-")); dirs.push(dir); return join(dir, "services.json") }
const STARTED = "Fri Nov 27 10:00:00 2026"
const entry: ServiceLedgerEntry = { pid: 5000, pgid: 5000, started: STARTED, program: "node", name: "dev", command: "npm run dev", cwd: "/Users/o/app" }
const leader = (over: Partial<ProcessIdentity> = {}): ProcessIdentity => ({ pgid: 5000, started: STARTED, command: "/usr/local/bin/node", ...over })
const onDisk = async (filePath: string) => JSON.parse(await readFile(filePath, "utf8")) as ServiceLedgerEntry[]

/** A tiny process table: the leader (pid 5000) and the group members. The ledger has no way to signal anything. */
function world(options: { leader?: ProcessIdentity | null; members?: number[]; unreadable?: "inspect" | "members" } = {}) {
  const state = { leader: options.leader === undefined ? leader() : options.leader, members: options.members ?? [5000] }
  return {
    state,
    inspect: async (pid: number): Promise<ProcessIdentity | null> => { if (options.unreadable === "inspect") throw new Error("ps timed out"); return pid === 5000 ? state.leader : null },
    members: async (): Promise<number[]> => { if (options.unreadable === "members") throw new Error("ps timed out"); return [...state.members] },
    sleep: async () => {},
  }
}

describe("service ledger: recording", () => {
  it("records the OS start time (UTC), the command and cwd, and removes entries", async () => {
    const filePath = await file()
    const ledger = new ServiceLedger({ filePath, ...world() })
    await ledger.add({ pid: 5000, program: "node", name: "dev", command: "npm run dev", cwd: "/Users/o/app" })
    expect(await onDisk(filePath)).toEqual([entry])
    await ledger.remove(5000)
    expect(await onDisk(filePath)).toEqual([])
  })

  it("retries the start-time read; an entry whose time could not be read is still shown at the next launch, never dropped", async () => {
    const filePath = await file()
    let calls = 0
    const ledger = new ServiceLedger({ filePath, sleep: async () => {}, inspect: async () => { calls++; if (calls < 3) throw new Error("busy"); return leader() }, members: async () => [5000] })
    await ledger.add({ pid: 5000, program: "node", name: "dev" })
    // Three reads for the instance lock (two fail, the third succeeds), then the first read of the service succeeds.
    expect(calls).toBe(4)
    expect((await onDisk(filePath))[0]).toMatchObject({ started: STARTED })

    const second = await file()
    const failing = new ServiceLedger({ filePath: second, sleep: async () => {}, inspect: async () => { throw new Error("ps failed") }, members: async () => [] })
    await failing.add({ pid: 5000, program: "node", name: "dev", command: "serve" })
    expect((await onDisk(second))[0]).toMatchObject({ started: "" })
    const next = new ServiceLedger({ filePath: second, ...world() })
    expect(await next.loadLeftovers()).toMatchObject([{ pid: 5000, command: "serve", pids: [5000] }])
    expect(await onDisk(second)).toHaveLength(1)
  })

  it("the default ps reads use only keywords of both macOS and Linux, the C locale, UTC and a timeout; the ledger has no signal call", async () => {
    const source = await readFile(join(__dirname, "..", "service-ledger.ts"), "utf8")
    expect(source).toMatch(/LC_ALL: "C"/)
    expect(source).toMatch(/TZ: "UTC"/)
    expect(source.match(/timeout:/g)!.length).toBeGreaterThanOrEqual(2)
    expect(source).toContain('["-o", "pid=,pgid=,lstart=,comm=", "-p"')
    expect(source).toContain('["-axo", "pid=,pgid="]')
    expect(source).not.toMatch(/process\.kill|\.kill\(|SIGTERM|SIGKILL|etimes/)
  })
})

describe("service ledger: a previous run's entries are shown, never signalled", () => {
  it("an entry whose leader is alive is kept in the file and shown with its group pids", async () => {
    const filePath = await file()
    await writeFile(filePath, JSON.stringify([entry]))
    const ledger = new ServiceLedger({ filePath, ...world({ members: [5000, 5001] }) })
    expect(await ledger.loadLeftovers()).toEqual([{ pid: 5000, name: "dev", program: "node", command: "npm run dev", cwd: "/Users/o/app", pids: [5000, 5001] }])
    expect(await onDisk(filePath)).toHaveLength(1)
    await ledger.close()
  })

  it("a reused pid (another start time) or an empty group is gone: dropped from the file, nothing shown", async () => {
    for (const w of [world({ leader: leader({ started: "Fri Nov 27 14:31:07 2026" }), members: [5000] }), world({ leader: null, members: [] })]) {
      const filePath = await file()
      await writeFile(filePath, JSON.stringify([entry]))
      const ledger = new ServiceLedger({ filePath, ...w })
      expect(await ledger.loadLeftovers()).toEqual([])
      expect(await onDisk(filePath)).toEqual([])
      await ledger.close()
    }
  })

  it("a leader that is gone while group members live on is shown with the members", async () => {
    const filePath = await file()
    await writeFile(filePath, JSON.stringify([entry]))
    const ledger = new ServiceLedger({ filePath, ...world({ leader: null, members: [5003, 5004] }) })
    expect(await ledger.loadLeftovers()).toMatchObject([{ pid: 5000, pids: [5003, 5004] }])
    await ledger.close()
  })

  it("a ps that fails keeps the entry and shows it", async () => {
    for (const unreadable of ["inspect", "members"] as const) {
      const filePath = await file()
      await writeFile(filePath, JSON.stringify([entry]))
      const ledger = new ServiceLedger({ filePath, ...world({ unreadable }), inspect: async pid => { if (unreadable === "inspect" && pid === 5000) throw new Error("ps timed out"); return pid === 5000 ? leader() : null } })
      expect(await ledger.loadLeftovers()).toMatchObject([{ pid: 5000, pids: [5000] }])
      expect(await onDisk(filePath)).toHaveLength(1)
      await ledger.close()
    }
  })

  it("the file is validated by schema: ids that are not positive integers, not their own group, or this app / its parent are dropped", async () => {
    const filePath = await file()
    const bad = [{ ...entry, pid: 0, pgid: 0 }, { ...entry, pid: 1, pgid: 1 }, { ...entry, pid: 5001, pgid: 5000 }, { ...entry, pid: process.pid, pgid: process.pid }, { ...entry, pid: process.ppid, pgid: process.ppid }, { ...entry, pid: 1.5, pgid: 1.5 }, null]
    await writeFile(filePath, JSON.stringify([...bad, entry]))
    const ledger = new ServiceLedger({ filePath, ...world() })
    expect(await ledger.loadLeftovers()).toMatchObject([{ pid: 5000 }])
    await ledger.close()
  })

  it("a damaged file is an empty ledger, and loading runs once", async () => {
    const filePath = await file()
    await writeFile(filePath, "{not json")
    const ledger = new ServiceLedger({ filePath, ...world() })
    expect(await ledger.loadLeftovers()).toEqual([])
    expect(ledger.loadLeftovers()).toBe(ledger.loadLeftovers())
    await ledger.close()
  })

  it("a service added during the load does not erase the entries still being examined", async () => {
    const filePath = await file()
    await writeFile(filePath, JSON.stringify([entry]))
    const w = world()
    const ledger = new ServiceLedger({ filePath, ...w })
    const loading = ledger.loadLeftovers()
    await ledger.add({ pid: 7000, program: "node", name: "new" })
    await loading
    expect((await onDisk(filePath)).map(row => row.pid).sort()).toEqual([5000, 7000])
    await ledger.close()
  })

  it("the owner's look again signals nothing: the row stays while the group lives (pids refreshed) and clears when it is gone", async () => {
    const filePath = await file()
    await writeFile(filePath, JSON.stringify([entry]))
    const w = world({ members: [5000, 5001] })
    const ledger = new ServiceLedger({ filePath, ...w })
    await ledger.loadLeftovers()
    w.state.members = [5001]
    expect(await ledger.recheckLeftover(5000)).toEqual({ ok: false, pids: [5001] })
    expect(ledger.leftovers()).toHaveLength(1)
    w.state.leader = null; w.state.members = []
    expect(await ledger.recheckLeftover(5000)).toEqual({ ok: true })
    expect(ledger.leftovers()).toEqual([])
    expect(await onDisk(filePath)).toEqual([])
    expect(await ledger.recheckLeftover(5000)).toEqual({ ok: false })
    await ledger.close()
  })

  it("dismissing removes the row and the file entry at once; a running service of this run is not dismissable", async () => {
    const filePath = await file()
    await writeFile(filePath, JSON.stringify([entry]))
    const ledger = new ServiceLedger({ filePath, ...world() })
    await ledger.loadLeftovers()
    await ledger.add({ pid: 7000, program: "node", name: "mine" })
    expect(await ledger.dismissLeftover(7000)).toBe(false)
    expect(await ledger.dismissLeftover(5000)).toBe(true)
    expect(ledger.leftovers()).toEqual([])
    expect((await onDisk(filePath)).map(row => row.pid)).toEqual([7000])
    await ledger.close()
  })
})

describe("service ledger: instance lock (protects the file, never hides entries)", () => {
  it("a second running instance writes nothing but still shows the entries; after the first quits the next launch works", async () => {
    const filePath = await file()
    await writeFile(filePath, JSON.stringify([entry]))
    const w = world()
    const first = new ServiceLedger({ filePath, ...w })
    // The lock holder is another live process, as another running Gora would be.
    await writeFile(`${filePath}.lock`, JSON.stringify({ pid: 4242, started: "Fri Nov 27 09:00:00 2026" }))
    const live = (pid: number) => pid === 4242 ? { pgid: 4242, started: "Fri Nov 27 09:00:00 2026", command: "/Applications/Gora.app/Contents/MacOS/Gora" } : w.state.leader
    const second = new ServiceLedger({ filePath, ...w, inspect: async pid => live(pid) })
    expect(await second.loadLeftovers()).toMatchObject([{ pid: 5000 }])
    await second.add({ pid: 7000, program: "node", name: "x" })
    expect(await second.dismissLeftover(5000)).toBe(true)
    expect(await onDisk(filePath)).toEqual([entry])
    await first.close()

    // Holder gone (stale lock): this instance takes over.
    const third = new ServiceLedger({ filePath, ...w, inspect: async pid => pid === 4242 ? null : w.state.leader })
    expect(await third.loadLeftovers()).toMatchObject([{ pid: 5000 }])
    await third.remove(5000)
    expect(await onDisk(filePath)).toEqual([])
    await third.close()
    await expect(readFile(`${filePath}.lock`, "utf8")).rejects.toThrow()
  })

  it("a lock written without a start time is not held forever by an unrelated process that reuses the writer's pid", async () => {
    const filePath = await file()
    await writeFile(filePath, JSON.stringify([entry]))
    await writeFile(`${filePath}.lock`, JSON.stringify({ pid: 4242, started: "" }))
    const wrote = new Date("2026-11-27T09:00:00Z")
    await utimes(`${filePath}.lock`, wrote, wrote)
    const w = world()
    const ledger = new ServiceLedger({ filePath, ...w, inspect: async pid => pid === 4242 ? { pgid: 4242, started: "Fri Nov 27 12:00:00 2026", command: "/Applications/Editor.app/Contents/MacOS/Editor" } : w.state.leader })
    await ledger.loadLeftovers()
    await ledger.remove(5000)
    expect(await onDisk(filePath)).toEqual([])
    await ledger.close()
  })

  it("still counts a process that started before the lock was written as the holder, and an undecidable one too (read-only, entries shown)", async () => {
    for (const started of ["Fri Nov 27 08:00:00 2026", "not a date"]) {
      const filePath = await file()
      await writeFile(filePath, JSON.stringify([entry]))
      await writeFile(`${filePath}.lock`, JSON.stringify({ pid: 4242, started: "" }))
      const wrote = new Date("2026-11-27T09:00:00Z")
      await utimes(`${filePath}.lock`, wrote, wrote)
      const w = world()
      const ledger = new ServiceLedger({ filePath, ...w, inspect: async pid => pid === 4242 ? { pgid: 4242, started, command: "/x" } : w.state.leader })
      expect(await ledger.loadLeftovers()).toMatchObject([{ pid: 5000 }])
      await ledger.remove(5000)
      expect(await onDisk(filePath)).toHaveLength(1)
    }
  })
})

describe("ps parsers: macOS (BSD) and Linux output", () => {
  it("macOS: pid=,pgid=,lstart=,comm= of a process started with a relative path", () => {
    expect(parseIdentity("17918 17916 Thu Nov 26 23:25:51 2026     ./cyberstrike-ai\n", 17918)).toEqual({ pgid: 17916, started: "Thu Nov 26 23:25:51 2026", command: "./cyberstrike-ai" })
    expect(parseIdentity("17918 17916 Thu Nov  5 03:25:51 2026     ./cyberstrike-ai\n", 17918)).toMatchObject({ started: "Thu Nov 5 03:25:51 2026" })
  })
  it("Linux lines and nothing at all (a pid that is not running prints nothing)", () => {
    expect(parseIdentity(" 5000  5000 Fri Nov 27 10:00:00 2026 node\n", 5000)).toEqual({ pgid: 5000, started: STARTED, command: "node" })
    expect(parseIdentity("", 999999)).toBeNull()
  })
  it("fails on unreadable output or another pid's row", () => {
    expect(() => parseIdentity("ps: illegal option -- x\n", 5)).toThrow()
    expect(() => parseIdentity("17918 17916 Thu Nov 26 23:25:51 2026 x\n", 5)).toThrow()
  })
  it("group members from the whole table (pid, pgid), and from macOS rows with the extra lstart column", () => {
    expect(parseGroupMembers(" 5000  5000\n 5001  5000\n 6000  6000\n\n", 5000)).toEqual([5000, 5001])
    expect(parseGroupMembers("17918 17916 Thu Nov 26 23:25:51 2026\n", 17916)).toEqual([17918])
    expect(parseGroupMembers("", 5000)).toEqual([])
    expect(() => parseGroupMembers("ps: illegal option\n", 5000)).toThrow()
  })
})
