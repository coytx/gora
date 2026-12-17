import Database from "better-sqlite3"
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { migrateDatabase } from "../../../db/migrate"
import { createFileManager } from "../../../../../server/file-manager/core"
import { configureFileMarksDatabase, fileManagerRouter } from "../file-manager"
import { setFileManager } from "../runtime-services"

let base: string
let db: Database.Database
beforeEach(async () => {
  db = new Database(":memory:")
  migrateDatabase(db)
  configureFileMarksDatabase(db)
  base = await mkdtemp(join(tmpdir(), "gora-fm-router-"))
  await mkdir(join(base, "library"), { recursive: true })
  setFileManager(createFileManager({ filesRoot: base, roots: [{ id: "library", label: "Библиотека" }] }))
})
afterEach(async () => { setFileManager(undefined); configureFileMarksDatabase(null); db.close(); await rm(base, { recursive: true, force: true }) })

const device = fileManagerRouter.createCaller({ getWindow: () => null, identity: { kind: "device", deviceId: "mac" } })
const agent = fileManagerRouter.createCaller({ getWindow: () => null, identity: { kind: "agent", tokenId: "t", scopes: ["*"] } })

describe("fileManager router", () => {
  it("refuses agent tokens", async () => {
    await expect(agent.list({ path: "library" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(agent.trash({ paths: ["library/x"] })).rejects.toMatchObject({ code: "FORBIDDEN" })
    for (const call of [() => agent.chmod({ paths: ["library/x"], mode: 0o777 }), () => agent.searchContent({ query: "пароль" }), () => agent.compress({ paths: ["library"] }),
      () => agent.starred(), () => agent.usage(), () => agent.writeText({ path: "library/x", text: "", baseRevision: "0".repeat(64) })])
      await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("pages listings, stars and remembers recent files, and follows renames", async () => {
    await writeFile(join(base, "library", "a.txt"), "a")
    await writeFile(join(base, "library", "b.txt"), "b")
    await device.star({ paths: ["library/a.txt"] })
    const page = await device.list({ path: "library", limit: 1 })
    expect(page).toMatchObject({ total: 2, hasMore: true, entries: [{ name: "a.txt", starred: true }] })
    await expect(device.star({ paths: ["library/нет.txt"] })).rejects.toMatchObject({ code: "NOT_FOUND" })
    const text = await device.readText({ path: "library/b.txt" })
    expect(text.revision).toMatch(/^[0-9a-f]{64}$/)
    expect((await device.recent()).map((e) => e.path)).toEqual(["library/b.txt"])
    await device.writeText({ path: "library/b.txt", text: "bb", baseRevision: text.revision! })
    await expect(device.writeText({ path: "library/b.txt", text: "x", baseRevision: text.revision! })).rejects.toMatchObject({ code: "CONFLICT", message: "Файл изменён в другом месте" })
    expect(await device.versions({ path: "library/b.txt" })).toHaveLength(1)
    const created = await device.createFile({ dir: "library", name: "пустой.txt" })
    expect(created.size).toBe(0)
    expect((await device.stat({ path: "library/a.txt" })).starred).toBe(true)
    expect((await device.starred()).map((e) => e.path)).toEqual(["library/a.txt"])
    // Marks of a missing file disappear; a rename keeps nothing stale behind.
    await rm(join(base, "library", "a.txt"))
    expect(await device.starred()).toEqual([])
    const usage = await device.usage()
    expect(usage.total).toBeGreaterThan(0)
    expect(usage.roots).toEqual([{ id: "library", label: "Библиотека", files: null, bytes: null }])
    expect((await device.limits()).maxUploadBytes).toBeGreaterThan(0)
  })

  it("runs archive jobs and folder sizes through the router", async () => {
    await mkdir(join(base, "library", "Папка"))
    await writeFile(join(base, "library", "Папка", "x.txt"), "x".repeat(100))
    const job = await device.compress({ paths: ["library/Папка"] })
    const done = await vi.waitFor(async () => { const current = await device.job({ id: job.id }); if (current.state === "running") throw new Error("running"); return current })
    expect(done).toMatchObject({ state: "done", result: { path: "library/Папка.zip" } })
    expect((await device.jobs()).map((j) => j.id)).toContain(job.id)
    expect((await device.cancelJob({ id: job.id })).cancelled).toBe(false)
    await expect(device.job({ id: "00000000-0000-4000-8000-000000000000" })).rejects.toMatchObject({ code: "NOT_FOUND" })
    const size = await vi.waitFor(async () => { const r = await device.du({ path: "library/Папка" }); if (r.state !== "done") throw new Error("running"); return r })
    expect(size).toMatchObject({ size: 100, files: 1 })
    await device.chmod({ paths: ["library/Папка/x.txt"], mode: 0o600 })
    expect((await device.stat({ path: "library/Папка/x.txt" })).permissions).toBe("rw-------")
    await device.mkdirp({ parent: "library", path: "a/b/c" })
    expect((await device.search({ query: "", kind: "dir", path: "library/a" })).map((e) => e.path)).toEqual(["library/a/b", "library/a/b/c"])
  })

  it("reports a fixed fake drive in demo mode, never the real disk", async () => {
    vi.stubEnv("GORA_DEMO", "1")
    try {
      const usage = await device.usage()
      expect(usage).toMatchObject({ total: 1_000_000_000_000, free: 742_000_000_000, used: 258_000_000_000 })
      expect(usage.roots).toEqual([{ id: "library", label: "Библиотека", files: 18_342, bytes: 164_800_000_000 }])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("maps file-manager errors to tRPC codes", async () => {
    await device.mkdir({ parent: "library", name: "Документы" })
    expect((await device.list({ path: "library" })).entries.map((e) => e.name)).toEqual(["Документы"])
    await expect(device.mkdir({ parent: "library", name: "Документы" })).rejects.toMatchObject({ code: "CONFLICT" })
    // A path refusal is not FORBIDDEN (the phone reads that as a revoked device): BAD_REQUEST + data.cause, Russian message.
    const outside = await device.list({ path: "library/../.." }).catch((e) => e)
    expect(outside).toMatchObject({ code: "BAD_REQUEST" })
    expect(outside.message).toMatch(/[А-Яа-я]/)
    expect((outside.cause as { procedureErrorData?: Record<string, unknown> }).procedureErrorData).toEqual({ cause: "FILE_PATH_UNAVAILABLE" })
    await expect(device.stat({ path: "library/нет" })).rejects.toMatchObject({ code: "NOT_FOUND" })
  })

  it("an OS permission error (EACCES) is BAD_REQUEST with data.cause FILE_PERMISSION_DENIED, never FORBIDDEN", async () => {
    if (process.getuid?.() === 0) return // root reads everything
    await writeFile(join(base, "library", "secret.txt"), "x")
    await chmod(join(base, "library", "secret.txt"), 0)
    try {
      const error = await device.readText({ path: "library/secret.txt" }).catch((e) => e)
      expect(error).toMatchObject({ code: "BAD_REQUEST" })
      expect(error.message).toMatch(/[А-Яа-я]/)
      expect((error.cause as { procedureErrorData?: Record<string, unknown> }).procedureErrorData).toEqual({ cause: "FILE_PERMISSION_DENIED" })
    } finally {
      await chmod(join(base, "library", "secret.txt"), 0o600)
    }
  })

  it("keeps Mac-only halves off the server", async () => {
    await expect(device.upload({ dir: "library", localPath: "/Users/x/a.jpg", key: "k" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" })
  })
})

describe("fileManager project roots and .git", () => {
  it("maps a project folder to its drive path on real paths, never a root, a link out, or .git", async () => {
    await mkdir(join(base, "library", "proj", ".git"), { recursive: true })
    await mkdir(join(base, "elsewhere"), { recursive: true })
    await symlink(join(base, "elsewhere"), join(base, "library", "hop"))
    expect(await device.projectRoot({ absolutePath: join(base, "library", "proj") })).toEqual({ path: "library/proj" })
    expect(await device.projectRoot({ absolutePath: join(base, "library") })).toEqual({ path: null })
    expect(await device.projectRoot({ absolutePath: join(base, "elsewhere") })).toEqual({ path: null })
    expect(await device.projectRoot({ absolutePath: join(base, "library", "hop") })).toEqual({ path: null })
    expect(await device.projectRoot({ absolutePath: join(base, "library", "proj", ".git") })).toEqual({ path: null })
    expect(await device.projectRoot({ absolutePath: join(base, "library", "gone") })).toEqual({ path: null })
    expect(await device.projectRoot({ absolutePath: "library/proj" })).toEqual({ path: null })
    await expect(agent.projectRoot({ absolutePath: join(base, "library", "proj") })).rejects.toMatchObject({ code: "FORBIDDEN" })
  })

  it("refuses writes inside .git and creating a .git entry, but still lists and reads", async () => {
    await mkdir(join(base, "library", "proj", ".git"), { recursive: true })
    await writeFile(join(base, "library", "proj", ".git", "HEAD"), "ref: refs/heads/main")
    await writeFile(join(base, "library", "proj", "a.txt"), "a")
    await expect(device.createFile({ dir: "library/proj/.git", name: "x" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(device.mkdir({ parent: "library/proj", name: ".git" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(device.rename({ path: "library/proj/a.txt", name: ".git" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(device.trash({ paths: ["library/proj/.git/HEAD"] })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(device.move({ paths: ["library/proj/a.txt"], to: "library/proj/.git" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect((await device.readText({ path: "library/proj/.git/HEAD" })).text).toContain("refs/heads")
    await expect(device.mkdir({ parent: "library/proj", name: "src" })).resolves.toBeTruthy()
  })
})
