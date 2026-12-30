/** The shared-file index and the drive's reads behind the switch `files`, with the real `gora-core` (`GORA_CORE_BIN`). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, statfs, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { nativeCore, setNativeCoreForTests } from "../main/lib/native"
import { FakeChild } from "../main/lib/native/__tests__/fake-child"
import { resetNativeHealth } from "../main/lib/native/health"
import { NativeSupervisor } from "../main/lib/native/supervisor"
import { createFileManager } from "./file-manager/core"
import { createFileJobs } from "./file-manager/jobs"
import { createIndexNoteCommit } from "./file-manager/index-commit"
import { withNativeDrive } from "./file-manager/native-drive"
import { createNativeIndex, nativeIndexBroken, resetNativeIndexFailures } from "./finder/shared-files-native"
import { SHARED_FILES_IGNORED_DIRECTORIES } from "./shared-files-runtime"
import { startSharedFiles } from "./shared-files-switch"

const binary = process.env.GORA_CORE_BIN
const cleanup: (() => Promise<void> | void)[] = []
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
/** A container's `/dev/shm` is 64 MB: a disk that can really be filled. A developer's large one is left alone. */
const smallDisk = await statfs("/dev/shm").then((info) => info.blocks * info.bsize <= 256 * 1024 * 1024, () => false)

beforeEach(() => {
  resetNativeHealth()
  resetNativeIndexFailures()
  setNativeCoreForTests(new NativeSupervisor({ log: () => {} }))
})
afterEach(async () => {
  for (const operation of cleanup.splice(0).reverse()) await operation()
  await nativeCore().stop()
  setNativeCoreForTests(null)
  vi.unstubAllEnvs()
})

const mode = (value: "off" | "shadow" | "on") => vi.stubEnv("GORA_NATIVE", value)

async function fixture(options: { watch?: boolean; fill?(files: string): Promise<void>; disk?: string } = {}) {
  const root = await mkdtemp(join(options.disk ?? tmpdir(), "gora-files-switch-")), profile = join(root, "profile"), files = join(root, "files")
  const db = new Database(":memory:")
  db.exec("CREATE TABLE assets(id TEXT PRIMARY KEY,external_path TEXT); CREATE TABLE space_sources(id TEXT PRIMARY KEY,local_path TEXT,extraction_status TEXT)")
  await mkdir(join(files, "library"), { recursive: true })
  await mkdir(join(files, "workspaces"), { recursive: true })
  await options.fill?.(files)
  const logs: string[] = []
  const shadows: Promise<void>[] = []
  const shared = await startSharedFiles({
    profileRoot: profile, filesRoot: files, sqlite: db, helperPath: join(process.cwd(), "src/server/finder/posix-commit.py"),
    watch: options.watch ?? false, checkMs: 100, log: (line) => logs.push(line), onShadow: (done) => shadows.push(done),
  })
  cleanup.push(async () => { await shared.stop(); db.close(); await rm(root, { recursive: true, force: true }) })
  const rows = () => {
    const stored = new Database(join(profile, "data/shared-files-index.db"), { readonly: true })
    try { return stored.prepare("SELECT id, root_id AS rootId, relative_path AS relativePath, state, sha256, version, stat_token AS statToken FROM shared_files ORDER BY relative_path, id").all() as Array<Record<string, string>> }
    finally { stored.close() }
  }
  return { root, profile, files, db, shared, logs, shadows, rows }
}

/** Waits for the switch to reach the wanted keeper. */
const keptBy = async (f: Awaited<ReturnType<typeof fixture>>, kind: "native" | "typescript") => {
  await f.shared.apply()
  await vi.waitFor(() => expect(f.shared.kind()).toBe(kind), { timeout: 60_000, interval: 50 })
}

/** Paged, so that the answer of a big index is read the way the router reads it. */
const all = async (f: Awaitable) => (await f.shared.index.page({ limit: 100_000 })).records
type Awaitable = Awaited<ReturnType<typeof fixture>>

const tree = async (files: string, count: number, bytes = 24) => {
  const folders = Math.ceil(count / 500)
  for (let folder = 0; folder < folders; folder++) {
    const dir = join(files, "workspaces", `p${folder % 10}`, `d${folder}`)
    await mkdir(dir, { recursive: true })
    await Promise.all(Array.from({ length: Math.min(500, count - folder * 500) }, (_, i) => writeFile(join(dir, `f${i}.txt`), `${folder}-${i}`.padEnd(bytes, "x"))))
  }
}

describe.skipIf(!binary)("shared-file index in gora-core", () => {
  it("keeps agents.db and identity across rename and deletion, and Node holds no record", async () => {
    mode("on")
    const f = await fixture()
    expect(f.shared.kind()).toBe("native")
    const source = join(f.files, "library", "source.txt"), destination = join(f.files, "library", "renamed.txt")
    await writeFile(source, "original")
    await f.shared.index.reconcileQuiet()
    const [first] = await all(f)
    expect(first).toMatchObject({ rootId: "library", relativePath: "source.txt", state: "present", sha256: sha("original") })
    expect(await f.shared.index.get(first!.id)).toEqual(first)
    expect(await f.shared.index.getByPath("library", "source.txt")).toEqual(first)
    expect(await f.shared.index.get("00000000-0000-4000-8000-000000000000")).toBeUndefined()
    expect(await f.shared.index.size()).toBe(1)
    f.db.prepare("INSERT INTO assets VALUES (?,?)").run("same-asset", source)
    f.db.prepare("INSERT INTO space_sources VALUES (?,?,?)").run("same-source", source, "ready")
    await rename(source, destination)
    await f.shared.index.reconcileQuiet()
    expect((await all(f))[0]!.id).toBe(first!.id)
    expect(f.db.prepare("SELECT * FROM assets").get()).toEqual({ id: "same-asset", external_path: destination })
    expect(f.db.prepare("SELECT * FROM space_sources").get()).toMatchObject({ local_path: destination, extraction_status: "ready" })
    await rm(destination)
    await f.shared.index.refresh([{ rootId: "library", relativePath: "renamed.txt" }])
    expect((await all(f))[0]).toMatchObject({ id: first!.id, state: "missing" })
    expect(f.db.prepare("SELECT * FROM space_sources").get()).toMatchObject({ extraction_status: "missing" })
    await expect(f.shared.index.readVersion(first!.id)).rejects.toMatchObject({ name: "SharedFileError", code: "SOURCE_MISSING", message: "The source file is missing; its document and history remain available" })
  })

  it("reads and writes versions with the same refusals as TypeScript, large and streamed content included", async () => {
    mode("on")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "a.txt"), "one") })
    const record = (await f.shared.index.getByPath("library", "a.txt"))!
    const read = await f.shared.index.readVersion(record.id)
    expect(read.data.toString()).toBe("one")
    const written = await f.shared.index.writeIfVersion(record.id, read.version, Buffer.from("two"))
    expect(written).toMatchObject({ id: record.id, sha256: sha("two") })
    await expect(f.shared.index.writeIfVersion(record.id, read.version, Buffer.from("no"))).rejects.toMatchObject({ code: "FILE_CONFLICT" })
    const large = Buffer.alloc(12 * 1024 * 1024, 7)
    const second = await f.shared.index.writeIfVersion(record.id, written.version, large)
    expect(second.sha256).toBe(sha(large))
    const streamed = await f.shared.index.writeIfVersion(record.id, second.version, (async function* () { yield Buffer.from("part one, "); yield Buffer.from("part two") })())
    expect(streamed.sha256).toBe(sha("part one, part two"))
    expect(await readFile(join(f.files, "library", "a.txt"), "utf8")).toBe("part one, part two")
    expect(await readdir(join(f.profile, "data", "shared-files-staged"))).toEqual([])
    await writeFile(join(f.files, "library", "a.txt"), Buffer.alloc(21 * 1024 * 1024, 1))
    await f.shared.index.reconcileQuiet()
    await expect(f.shared.index.readVersion(record.id)).rejects.toMatchObject({ code: "FILE_TOO_LARGE", message: "Use the streaming asset endpoint for large shared files" })
  })

  it("moves to gora-core and back live, without hashing an unchanged file again", async () => {
    mode("off")
    const f = await fixture({ fill: async (files) => { await tree(files, 1200); await writeFile(join(files, "library", "gone.txt"), "gone") } })
    await f.shared.index.reconcileQuiet()
    await rm(join(f.files, "library", "gone.txt"))
    await f.shared.index.reconcileQuiet()
    expect(f.shared.kind()).toBe("typescript")
    const before = f.rows()
    expect(before).toHaveLength(1201)
    // A marked hash stays as long as the file is not read again.
    const mark = (value: string) => {
      const stored = new Database(join(f.profile, "data/shared-files-index.db"))
      try { stored.prepare("UPDATE shared_files SET sha256 = ? WHERE relative_path = ?").run(value, "p1/d1/f7.txt") }
      finally { stored.close() }
    }
    const marked = () => f.rows().find((row) => row.relativePath === "p1/d1/f7.txt")!.sha256
    mark("a".repeat(64))
    mode("on")
    await keptBy(f, "native")
    await f.shared.index.reconcileQuiet()
    expect(marked()).toBe("a".repeat(64))
    expect(f.rows().map(({ sha256: _, ...row }) => row)).toEqual(before.map(({ sha256: _, ...row }) => row))
    // a change seen only by the sidecar, then back
    await writeFile(join(f.files, "workspaces", "p0", "d0", "f1.txt"), "written while gora-core keeps the index")
    await rename(join(f.files, "workspaces", "p2", "d2", "f2.txt"), join(f.files, "workspaces", "p2", "d2", "moved.txt"))
    await f.shared.index.reconcileQuiet()
    const native = f.rows()
    mode("off")
    await keptBy(f, "typescript")
    await f.shared.index.reconcileQuiet()
    expect(f.rows()).toEqual(native)
    expect(marked()).toBe("a".repeat(64))
    expect(await f.shared.index.size()).toBe(1201)
  })

  it("asks during the switch are answered, by one keeper or the other", async () => {
    mode("off")
    const f = await fixture({ fill: (files) => tree(files, 2000) })
    await f.shared.index.reconcileQuiet()
    const record = (await f.shared.index.getByPath("workspaces", "p0/d0/f0.txt"))!
    for (const next of ["on", "off", "on"] as const) {
      mode(next)
      const answers = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
        await new Promise((done) => setTimeout(done, i * 5))
        return (await f.shared.index.get(record.id))?.id
      }))
      expect(new Set(answers)).toEqual(new Set([record.id]))
      await keptBy(f, next === "on" ? "native" : "typescript")
    }
  })

  it("survives kill -9 in the middle of a full pass: nothing lost, nothing doubled, started again by itself", async () => {
    mode("on")
    const f = await fixture({ watch: true })
    await f.shared.index.reconcileQuiet()
    await tree(f.files, 6000, 4096)
    for (let kills = 0; kills < 3; kills++) {
      const pass = f.shared.index.reconcileQuiet().then(() => "done", (error: { code?: string }) => error.code)
      await vi.waitFor(() => expect(f.rows().length).toBeGreaterThan(kills * 1500), { timeout: 30_000, interval: 10 })
      const pid = nativeCore().state().pid!
      process.kill(pid, "SIGKILL")
      expect(["done", "CRASHED"]).toContain(await pass)
      await vi.waitFor(() => { expect(nativeCore().state().pid).toBeTruthy(); expect(nativeCore().state().pid).not.toBe(pid) }, { timeout: 30_000 })
    }
    await f.shared.index.reconcileQuiet()
    const rows = f.rows().filter((row) => row.state === "present")
    expect(rows).toHaveLength(6000)
    expect(new Set(rows.map((row) => row.relativePath)).size).toBe(6000)
    expect(new Set(rows.map((row) => row.id)).size).toBe(6000)
    expect(f.shared.kind()).toBe("native")
  })

  it("leaves a whole file after kill -9 in the middle of a save", async () => {
    mode("on")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "big.bin"), Buffer.alloc(1024, 1)) })
    const record = (await f.shared.index.getByPath("library", "big.bin"))!
    let version = record.version, content = Buffer.alloc(1024, 1)
    for (let turn = 0; turn < 3; turn++) {
      const next = Buffer.alloc(64 * 1024 * 1024, 2 + turn)
      const save = f.shared.index.writeIfVersion(record.id, version, next).then(() => "done", (error: { code?: string }) => error.code)
      await new Promise((done) => setTimeout(done, 40 + turn * 120))
      process.kill(nativeCore().state().pid!, "SIGKILL")
      expect(["done", "CRASHED"]).toContain(await save)
      const now = await readFile(join(f.files, "library", "big.bin"))
      expect([sha(content), sha(next)]).toContain(sha(now))
      content = now
      await f.shared.index.reconcileQuiet()
      const present = f.rows().filter((row) => row.state === "present" && row.relativePath === "big.bin")
      expect(present).toHaveLength(1)
      version = present[0]!.version!
      expect(present[0]!.id).toBe(record.id)
    }
  })

  it("keeps the document's id at its path after kill -9 between the swap and the index write", async () => {
    mode("on")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "big.bin"), Buffer.alloc(1024, 1)) })
    const path = join(f.files, "library", "big.bin")
    const record = (await f.shared.index.getByPath("library", "big.bin"))!
    f.db.prepare("INSERT INTO assets VALUES (?,?)").run("asset", path)
    // large enough that the sidecar is still hashing what it published when the kill arrives
    const next = Buffer.alloc(192 * 1024 * 1024, 2)
    const save = f.shared.index.writeIfVersion(record.id, record.version, next).then(() => "done", (error: { code?: string }) => error.code)
    await vi.waitFor(async () => expect((await stat(path)).size).toBe(next.length), { timeout: 60_000, interval: 1 })
    process.kill(nativeCore().state().pid!, "SIGKILL")
    expect(await save).toBe("CRASHED")
    // the index was not written
    expect(f.rows().map((row) => [row.relativePath, row.sha256])).toEqual([["big.bin", sha(Buffer.alloc(1024, 1))]])
    await f.shared.index.reconcileQuiet()
    const rows = f.rows()
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.relativePath === "big.bin")).toMatchObject({ id: record.id, state: "present", sha256: sha(next) })
    const copy = rows.find((row) => row.relativePath!.startsWith("Gora-conflict-"))!
    expect(copy.sha256).toBe(sha(Buffer.alloc(1024, 1)))
    expect(copy.id).not.toBe(record.id)
    expect(f.db.prepare("SELECT external_path FROM assets").pluck().get()).toBe(path)
  })

  it("counts one end of the sidecar once, also when the index was starting", async () => {
    let starts = 0
    setNativeCoreForTests(new NativeSupervisor({
      log: () => {}, findBinary: () => "/bin/gora-core",
      spawn: () => {
        const child = new FakeChild()
        child.onCall = (head) => {
          if (head.m === "files.start" && ++starts <= 3) queueMicrotask(() => child.exit(1))
          else child.say({ t: "ok", id: head.id, r: {} })
        }
        return child
      },
    }))
    const root = await mkdtemp(join(tmpdir(), "gora-files-counted-")), db = new Database(":memory:")
    const native = createNativeIndex({ profileRoot: join(root, "profile"), filesRoot: join(root, "files"), sqlite: db, log: () => {}, giveUp: () => false })
    cleanup.push(async () => { await native.stop(); db.close(); await rm(root, { recursive: true, force: true }) })
    await vi.waitFor(async () => { await native.ready() }, { timeout: 20_000, interval: 100 })
    expect(starts).toBe(4)
    expect(nativeIndexBroken()).toBe(false)
  })

  it("repeats a batch that agents.db could not take", async () => {
    mode("on")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "a.txt"), "one") })
    const [first] = await all(f)
    f.db.prepare("INSERT INTO assets VALUES (?,?)").run("asset", join(f.files, "library", "a.txt"))
    f.db.exec("ALTER TABLE assets RENAME TO away")
    await rename(join(f.files, "library", "a.txt"), join(f.files, "library", "b.txt"))
    await expect(f.shared.index.reconcileQuiet()).rejects.toThrow(/assets/)
    expect(f.rows()[0]).toMatchObject({ relativePath: "a.txt" })
    f.db.exec("ALTER TABLE away RENAME TO assets")
    await f.shared.index.reconcileQuiet()
    expect(f.rows()).toEqual([expect.objectContaining({ id: first!.id, relativePath: "b.txt", state: "present" })])
    expect(f.db.prepare("SELECT external_path FROM assets").pluck().get()).toBe(join(f.files, "library", "b.txt"))
  })

  it.skipIf(!smallDisk)("loses and doubles nothing on a full disk", async () => {
    mode("on")
    const f = await fixture({
      disk: "/dev/shm",
      fill: async (files) => {
        await tree(files, 1000)
        await writeFile(join(files, "library", "a.bin"), Buffer.alloc(2 * 1024 * 1024, 1))
        await writeFile(join(files, "library", "pack.bin"), Buffer.alloc(8 * 1024 * 1024))
      },
    })
    const fm = createFileManager({ filesRoot: f.files, roots: [{ id: "library", label: "L" }, { id: "workspaces", label: "W" }] })
    const jobs = createFileJobs(fm)
    const ended = async (id: string) => { await vi.waitFor(() => expect(jobs.get(id)!.state).not.toBe("running"), { timeout: 30_000 }); return jobs.get(id)! }
    expect((await ended((await jobs.compress({ paths: ["library/pack.bin"] })).id)).state).toBe("done")
    await rm(join(f.files, "library", "pack.bin"))
    await f.shared.index.reconcileQuiet()
    const record = (await f.shared.index.getByPath("library", "a.bin"))!
    f.db.prepare("INSERT INTO assets VALUES (?,?)").run("asset", join(f.files, "library", "a.bin"))
    const before = f.rows()

    const filler: string[] = []
    for (let size = 1024 * 1024, n = 0; size >= 1; size = Math.floor(size / 4)) {
      for (;;) {
        const path = join(f.root, `filler-${n++}`)
        filler.push(path)
        try { await writeFile(path, Buffer.alloc(size)) } catch { break }
      }
    }
    await rename(join(f.files, "library", "a.bin"), join(f.files, "library", "b.bin"))
    for (let i = 0; i < 300; i++) await rename(join(f.files, "workspaces", "p0", "d0", `f${i}.txt`), join(f.files, "workspaces", "p0", "d0", `moved-${i}.txt`))
    const pass = await f.shared.index.reconcileQuiet().then(() => "done", () => "failed")
    const saved = await f.shared.index.writeIfVersion(record.id, record.version, Buffer.alloc(3 * 1024 * 1024, 9)).then(() => "done", () => "failed")
    const unpacked = await ended((await jobs.extract({ path: "library/pack.zip" })).id)
    console.log(`full disk: pass ${pass}, save ${saved}, extract ${unpacked.state} (${unpacked.error})`)
    expect(saved).toBe("failed")
    expect(unpacked.state).toBe("failed")
    expect((await readdir(join(f.files, "library"))).filter((name) => !name.startsWith(".gora-") && !name.startsWith("Gora-"))).toEqual(["b.bin", "pack.zip"])
    expect(sha(await readFile(join(f.files, "library", "b.bin")))).toBe(sha(Buffer.alloc(2 * 1024 * 1024, 1)))

    for (const path of filler) await rm(path, { force: true })
    await f.shared.index.reconcileQuiet()
    const after = f.rows()
    expect(after.filter((row) => row.state === "present").map((row) => row.id).sort()).toEqual(before.filter((row) => row.state === "present").map((row) => row.id).sort())
    expect(after.find((row) => row.id === record.id)).toMatchObject({ relativePath: "b.bin", state: "present" })
    expect(f.db.prepare("SELECT external_path FROM assets").pluck().get()).toBe(join(f.files, "library", "b.bin"))
  })

  it("answers reads while a full pass walks and hashes", async () => {
    mode("on")
    const f = await fixture({ watch: false, fill: (files) => tree(files, 3000) })
    const record = (await f.shared.index.getByPath("workspaces", "p0/d0/f0.txt"))!
    await writeFile(join(f.files, "library", "huge.bin"), Buffer.alloc(700 * 1024 * 1024, 3))
    let passing = true
    const began = performance.now()
    const pass = f.shared.index.reconcileQuiet().then(() => { passing = false; return performance.now() - began })
    const waits: number[] = []
    while (passing) {
      const asked = performance.now()
      expect((await f.shared.index.get(record.id))?.id).toBe(record.id)
      expect((await f.shared.index.readVersion(record.id)).data.length).toBe(24)
      if (passing) waits.push(performance.now() - asked)
      await new Promise((done) => setTimeout(done, 10))
    }
    const took = await pass
    waits.sort((a, b) => a - b)
    console.log(`reads during a pass of ${Math.round(took)} ms: ${waits.length} asked, median ${waits[waits.length >> 1]?.toFixed(1)} ms, max ${waits.at(-1)?.toFixed(1)} ms`)
    expect(waits.length).toBeGreaterThan(5)
    expect(waits.at(-1)!).toBeLessThan(took / 2)
  })

  it("pages only what a restricted device may reach, as TypeScript does", async () => {
    mode("off")
    const f = await fixture({ fill: (files) => tree(files, 1500) })
    await f.shared.index.reconcileQuiet()
    const input = { limit: 40, offset: 30, accept: (record: { relativePath: string }) => record.relativePath.startsWith("p1/") }
    const typescript = await f.shared.index.page(input)
    mode("on")
    await keptBy(f, "native")
    const native = await f.shared.index.page(input)
    expect({ total: native.total, truncated: native.truncated }).toEqual({ total: typescript.total, truncated: typescript.truncated })
    expect(native.records.map((record) => record.id)).toEqual(typescript.records.map((record) => record.id))
    expect((await f.shared.index.page({ limit: 5, offset: 1498 })).records).toHaveLength(2)
  })

  it("stays with TypeScript without a binary", async () => {
    mode("on")
    vi.stubEnv("GORA_CORE_BIN", "/nonexistent/gora-core")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "a.txt"), "one") })
    expect(f.shared.kind()).toBe("typescript")
    expect(await f.shared.index.size()).toBe(1)
  })

  it("gives the drive's answers and errors as TypeScript does, and compares them in shadow", async () => {
    mode("off")
    const fill = async (files: string) => {
      await mkdir(join(files, "workspaces", "Проект", "docs", "node_modules"), { recursive: true })
      await writeFile(join(files, "workspaces", "Проект", "docs", "Отчёт 2.md"), "# Отчёт\n")
      await writeFile(join(files, "workspaces", "Проект", "docs", "Отчёт 10.md"), "x".repeat(2000))
      await writeFile(join(files, "workspaces", "Проект", "docs", "ещё.bin"), Buffer.from([0, 1, 2, 3]))
      await writeFile(join(files, "workspaces", "Проект", "docs", ".hidden"), "h")
      await writeFile(join(files, "workspaces", "Проект", "docs", "Gora-conflict-1--a"), "c")
      await writeFile(join(files, "workspaces", "Проект", "docs", "node_modules", "отчёт.js"), "x")
      await symlink("Отчёт 2.md", join(files, "workspaces", "Проект", "docs", "ссылка"))
      await symlink("/etc/passwd", join(files, "workspaces", "Проект", "docs", "наружу"))
      await writeFile(join(files, "library", "big.txt"), "строка\n".repeat(200_000))
      await writeFile(join(files, "library", "closed.txt"), "secret")
      await chmod(join(files, "library", "closed.txt"), 0o000)
    }
    const f = await fixture({ fill })
    await f.shared.index.reconcileQuiet()
    const hidden = new Set<string>()
    const commit = createIndexNoteCommit({ index: f.shared.index, rootPath: (id) => join(f.files, id) })
    const plain = createFileManager({
      filesRoot: f.files, roots: [{ id: "library", label: "Library" }, { id: "workspaces", label: "Projects" }],
      ignoredDirectoryNames: SHARED_FILES_IGNORED_DIRECTORIES, catalog: f.shared.catalog, hiddenPaths: () => hidden,
      commitExisting: commit.commitExisting,
    })
    const drive = withNativeDrive(plain, f.shared.drive, () => hidden)
    const outcome = async (run: () => Promise<unknown>) => {
      try { return { value: JSON.parse(JSON.stringify(await run())) as unknown } }
      catch (error) { const e = error as { name: string; code?: string; message: string }; return { name: e.name, code: e.code, message: e.message } }
    }
    const docs = "workspaces/Проект/docs"
    const asks: Array<(files: typeof plain) => Promise<unknown>> = [
      (files) => files.list({ path: docs }),
      (files) => files.list({ path: docs, showHidden: true, links: true, sort: "size", direction: "desc" }),
      (files) => files.list({ path: docs, sort: "kind", offset: 1, limit: 2 }),
      (files) => files.list({ path: "workspaces/нет" }),
      (files) => files.list({ path: "../etc" }),
      (files) => files.stat(docs),
      (files) => files.stat(`${docs}/Отчёт 2.md`),
      (files) => files.stat(`${docs}/наружу`),
      (files) => files.stat("library/нет.txt"),
      (files) => files.readText({ path: `${docs}/Отчёт 2.md` }),
      (files) => files.readText({ path: `${docs}/ещё.bin` }),
      (files) => files.readText({ path: "library/big.txt", maxBytes: 1001 }),
      (files) => files.readText({ path: "library/closed.txt" }),
      (files) => files.readText({ path: docs }),
      (files) => files.readNote(`${docs}/Отчёт 10.md`),
      (files) => files.readNote("library/нет.md"),
      (files) => files.search({ query: "отчёт" }),
      (files) => files.search({ query: "отч", path: "workspaces/Проект", kind: "file", minSize: 100 }),
      (files) => files.search({ query: "", categories: ["image"] }),
    ]
    const expected = []
    for (const ask of asks) expected.push(await outcome(() => ask(plain)))

    mode("shadow")
    for (const [i, ask] of asks.entries()) expect(await outcome(() => ask(drive)), `shadow ${i}`).toEqual(expected[i])
    await Promise.all(f.shadows)
    expect(f.logs.filter((line) => line.includes("shadow") && !/: (same|both refused);/.test(line))).toEqual([])
    expect(f.logs.filter((line) => line.includes("shadow: same")).length).toBeGreaterThan(8)
    expect(f.shared.kind()).toBe("typescript")

    mode("on")
    await keptBy(f, "native")
    const calls: string[] = []
    const core = nativeCore()
    const send = core.call.bind(core)
    vi.spyOn(core, "call").mockImplementation((method, ...rest) => { calls.push(method); return send(method, ...rest) })
    for (const [i, ask] of asks.entries()) expect(await outcome(() => ask(drive)), `on ${i}`).toEqual(expected[i])
    expect(calls.filter((method) => ["files.list", "files.stat", "files.readText", "files.readNote", "files.search"].includes(method))).toHaveLength(asks.length)
    // a pre-save copy that waits for its cleanup is not listed by either
    hidden.add(join(f.files, "workspaces", "Проект", "docs", "Отчёт 2.md"))
    const names = (await drive.list({ path: docs })).entries.map((entry) => entry.name)
    expect(names).not.toContain("Отчёт 2.md")
    expect(await outcome(() => drive.list({ path: docs }))).toEqual(await outcome(() => plain.list({ path: docs })))
    // a sidecar that is gone costs nothing but time
    process.kill(nativeCore().state().pid!, "SIGKILL")
    expect((await drive.list({ path: docs })).entries.map((entry) => entry.name)).toEqual(names)
  })

  const driveOf = (f: Awaited<ReturnType<typeof fixture>>, hidden: Set<string>) => withNativeDrive(createFileManager({
    filesRoot: f.files, roots: [{ id: "library", label: "L" }, { id: "workspaces", label: "W" }],
    ignoredDirectoryNames: SHARED_FILES_IGNORED_DIRECTORIES, hiddenPaths: () => hidden,
  }), f.shared.drive, () => hidden)

  it("compares in shadow again after the switch passed through on", async () => {
    mode("shadow")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "a.txt"), "one") })
    const drive = driveOf(f, new Set())
    const compared = async () => {
      f.logs.length = 0
      await drive.list({ path: "library" })
      await Promise.all(f.shadows.splice(0))
      return f.logs.filter((line) => line.includes("files.list shadow")).map((line) => line.split(";")[0])
    }
    expect(await compared()).toEqual(["[native] files.list shadow: same"])
    mode("on")
    await keptBy(f, "native")
    mode("shadow")
    await keptBy(f, "typescript")
    expect(await compared()).toEqual(["[native] files.list shadow: same"])
  })

  it("sends the hidden set again after a call that failed", async () => {
    mode("on")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "a.md"), "one") })
    const hidden = new Set<string>()
    const drive = driveOf(f, hidden)
    const names = async () => (await drive.list({ path: "library" })).entries.map((entry) => entry.name)
    expect(await names()).toEqual(["a.md"])
    const core = nativeCore()
    const send = core.call.bind(core)
    let failures = 1
    vi.spyOn(core, "call").mockImplementation((method, ...rest) =>
      method === "files.hidden" && failures-- > 0 ? Promise.reject(new Error("lost on the way")) : send(method, ...rest))
    hidden.add(join(f.files, "library", "a.md"))
    expect(await names()).toEqual([])
    // from the sidecar again, which must have learnt of the set by now
    expect(await names()).toEqual([])
  })

  it("does not wait for a hung sidecar for ever", async () => {
    mode("on")
    const f = await fixture({ fill: (files) => writeFile(join(files, "library", "a.txt"), "one") })
    const pid = nativeCore().state().pid!
    process.kill(pid, "SIGSTOP")
    const began = Date.now()
    await expect(f.shared.index.size()).rejects.toMatchObject({ code: "TIMEOUT" })
    await vi.waitFor(() => expect(nativeCore().state().pid).not.toBe(pid), { timeout: 40_000, interval: 200 })
    expect(await f.shared.index.size()).toBe(1)
    console.log(`hung sidecar replaced after ${Math.round((Date.now() - began) / 1000)} s`)
    expect((await stat(join(f.profile, "data/shared-files-index.db"))).size).toBeGreaterThan(0)
    // a long call does not wait out its timeout: the heartbeat finds the hung process, and the pass is asked again
    const next = nativeCore().state().pid!
    process.kill(next, "SIGSTOP")
    const again = Date.now()
    await f.shared.index.reconcileQuiet()
    expect(nativeCore().state().pid).not.toBe(next)
    console.log(`hung during a long call: answered after ${Math.round((Date.now() - again) / 1000)} s`)
  }, 200_000)
})
