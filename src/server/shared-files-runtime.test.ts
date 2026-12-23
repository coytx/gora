import { afterEach, describe, expect, it, vi } from "vitest"
import Database from "better-sqlite3"
import { mkdtemp, mkdir, writeFile, rename, readFile, rm, stat, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startServerSharedFiles } from "./shared-files-runtime"
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const operation of cleanup.splice(0).reverse()) await operation() })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "gora-shared-runtime-")), profile = join(root, "profile"), files = join(root, "files")
  const db = new Database(":memory:")
  db.exec("CREATE TABLE assets(id TEXT PRIMARY KEY,external_path TEXT); CREATE TABLE space_sources(id TEXT PRIMARY KEY,local_path TEXT,extraction_status TEXT)")
  cleanup.push(async () => { db.close(); await rm(root, { recursive: true, force: true }) })
  const options = { profileRoot: profile, filesRoot: files, sqlite: db, helperPath: join(process.cwd(), "src/server/finder/posix-commit.py"), watch: false }
  const service = await startServerSharedFiles(options)
  return { options, service, db, root, profile, files }
}
describe("server shared-file metadata integration", () => {
  it("retains asset/document identity across external rename, deletion and server restart", async () => {
    const f = await fixture(), source = join(f.files, "library", "source.txt"), destination = join(f.files, "library", "renamed.txt")
    await writeFile(source, "original")
    const [first] = await f.service.index.reconcile()
    f.db.prepare("INSERT INTO assets VALUES (?,?)").run("same-asset", source)
    f.db.prepare("INSERT INTO space_sources VALUES (?,?,?)").run("same-source", source, "ready")
    await rename(source, destination)
    expect((await f.service.index.reconcile())[0].id).toBe(first.id)
    expect(f.db.prepare("SELECT * FROM assets").get()).toEqual({ id: "same-asset", external_path: destination })
    expect(f.db.prepare("SELECT * FROM space_sources").get()).toMatchObject({ id: "same-source", local_path: destination })
    f.service.stop()
    const restarted = await startServerSharedFiles(f.options)
    expect((await restarted.index.reconcile())[0].id).toBe(first.id)
    await rm(destination)
    expect((await restarted.index.reconcile())[0]).toMatchObject({ id: first.id, state: "missing" })
    expect(f.db.prepare("SELECT * FROM space_sources").get()).toMatchObject({ id: "same-source", extraction_status: "missing" })
    restarted.stop()
    const stored = new Database(join(f.profile, "data/shared-files-index.db"), { readonly: true })
    try { expect(stored.prepare("SELECT id, state FROM shared_files").all()).toEqual([{ id: first.id, state: "missing" }]) }
    finally { stored.close() }
    await expect(stat(join(f.profile, "data/shared-files-index.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })
  it("imports the legacy JSON index once, keeping identities, and leaves the JSON untouched for rollback", async () => {
    const root = await mkdtemp(join(tmpdir(), "gora-shared-legacy-")), profile = join(root, "profile"), files = join(root, "files")
    const db = new Database(":memory:")
    db.exec("CREATE TABLE assets(id TEXT PRIMARY KEY,external_path TEXT); CREATE TABLE space_sources(id TEXT PRIMARY KEY,local_path TEXT,extraction_status TEXT)")
    cleanup.push(async () => { db.close(); await rm(root, { recursive: true, force: true }) })
    const options = { profileRoot: profile, filesRoot: files, sqlite: db, helperPath: join(process.cwd(), "src/server/finder/posix-commit.py"), watch: false }
    await mkdir(join(files, "library"), { recursive: true })
    await writeFile(join(files, "library", "kept.txt"), "legacy")
    const first = await startServerSharedFiles(options)
    const [original] = await first.index.reconcile()
    first.stop()
    // Simulate a profile written by the JSON-backed release: no SQLite index yet.
    await rm(join(profile, "data/shared-files-index.db"))
    await rm(join(profile, "data/shared-files-index.db-wal"), { force: true })
    await rm(join(profile, "data/shared-files-index.db-shm"), { force: true })
    const legacy = JSON.stringify([original])
    await writeFile(join(profile, "data/shared-files-index.json"), legacy)
    const upgraded = await startServerSharedFiles(options)
    expect(upgraded.index.snapshot()).toEqual([original])
    await writeFile(join(files, "library", "kept.txt"), "changed after upgrade")
    expect((await upgraded.index.reconcile())[0]).toMatchObject({ id: original.id, state: "present" })
    upgraded.stop()
    expect(await readFile(join(profile, "data/shared-files-index.json"), "utf8")).toBe(legacy)
    // Later starts read SQLite, not the (stale) JSON.
    const again = await startServerSharedFiles(options)
    expect(again.index.snapshot()[0]).toMatchObject({ id: original.id })
    expect(again.index.snapshot()[0].sha256).not.toBe(original.sha256)
    again.stop()
  })
  it.skipIf(process.getuid?.() === 0)("starts and logs instead of failing when a workspace holds an unreadable file or directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "gora-shared-eacces-")), profile = join(root, "profile"), files = join(root, "files")
    const db = new Database(":memory:")
    db.exec("CREATE TABLE assets(id TEXT PRIMARY KEY,external_path TEXT); CREATE TABLE space_sources(id TEXT PRIMARY KEY,local_path TEXT,extraction_status TEXT)")
    const audit = join(files, "workspaces", "audits", "server-runtime-acceptance")
    cleanup.push(async () => { db.close(); await chmod(join(files, "workspaces", "private-dir"), 0o700).catch(() => {}); await rm(root, { recursive: true, force: true }) })
    await mkdir(audit, { recursive: true })
    await writeFile(join(audit, "final-checks.py"), "print('root only')")
    await writeFile(join(audit, "notes.md"), "readable")
    await mkdir(join(files, "workspaces", "private-dir"))
    await writeFile(join(files, "workspaces", "private-dir", "inner.txt"), "hidden")
    await chmod(join(audit, "final-checks.py"), 0o000)
    await chmod(join(files, "workspaces", "private-dir"), 0o000)
    const messages: string[] = []
    const service = await startServerSharedFiles({ profileRoot: profile, filesRoot: files, sqlite: db, helperPath: join(process.cwd(), "src/server/finder/posix-commit.py"), watch: false, log: (message) => messages.push(message) })
    expect(service.index.snapshot().map(file => file.relativePath)).toEqual(["audits/server-runtime-acceptance/notes.md"])
    expect(messages).toEqual([
      expect.stringMatching(/skipped unreadable .*final-checks\.py \(EACCES\)/),
      expect.stringMatching(/skipped unreadable .*private-dir \(EACCES\)/),
    ])
    await service.index.reconcile()
    expect(messages).toHaveLength(2)
    service.stop()
  })
  it("does not index dependency/toolchain data or reserved private directories", async () => {
    const f = await fixture()
    for (const folder of [".toolchain", "node_modules", "vault", ".git"]) {
      await mkdir(join(f.files, "workspaces", folder), { recursive: true })
      await writeFile(join(f.files, "workspaces", folder, "file.txt"), "fixture")
    }
    await writeFile(join(f.files, "library", "normal.txt"), "normal")
    expect((await f.service.index.reconcile()).map(x => x.relativePath)).toEqual(["normal.txt"])
  })
  it("finds files and folders by name through the trigram index, and builds it after an upgrade", async () => {
    const f = await fixture()
    await mkdir(join(f.files, "workspaces", "Проект Альфа", "docs"), { recursive: true })
    await writeFile(join(f.files, "workspaces", "Проект Альфа", "docs", "Отчёт за май.pdf"), "x")
    await writeFile(join(f.files, "library", "заметка.md"), "yy")
    await f.service.index.reconcile()
    await vi.waitFor(() => expect(f.service.catalog.ready()).toBe(true))
    const search = (input: Partial<Parameters<typeof f.service.catalog.searchNames>[0]>) => f.service.catalog.searchNames({ needle: "", limit: 50, ...input })
    expect(search({ needle: "ОТЧЁТ" })).toEqual([{ rootId: "workspaces", relativePath: "Проект Альфа/docs/Отчёт за май.pdf", kind: "file" }])
    expect(search({ needle: "альфа" })).toEqual([{ rootId: "workspaces", relativePath: "Проект Альфа", kind: "dir" }])
    expect(search({ needle: "doc", kind: "dir" })).toEqual([{ rootId: "workspaces", relativePath: "Проект Альфа/docs", kind: "dir" }])
    // Only the item's own name matches, never a parent folder's.
    expect(search({ needle: "проект", kind: "file" })).toEqual([])
    expect(search({ needle: "май", rootId: "workspaces", prefix: "Проект Альфа" })).toHaveLength(1)
    expect(search({ needle: "за май", rootId: "workspaces", prefix: "Проект" })).toEqual([])
    expect(search({ needle: "заметка", minSize: 3 })).toEqual([])
    expect(search({ needle: "заметка", maxSize: 3 })).toEqual([{ rootId: "library", relativePath: "заметка.md", kind: "file" }])
    expect(search({ needle: '"; DROP' })).toEqual([])
    await rename(join(f.files, "library", "заметка.md"), join(f.files, "library", "список.md"))
    await f.service.index.reconcile()
    expect(search({ needle: "заметка" })).toEqual([])
    expect(search({ needle: "список" })).toHaveLength(1)
    expect(f.service.catalog.totals!().sort((a, b) => a.rootId.localeCompare(b.rootId))).toEqual([
      { rootId: "library", files: 1, bytes: 2 }, { rootId: "workspaces", files: 1, bytes: 1 },
    ])
    f.service.catalog.forgetDirectory!("workspaces", "Проект Альфа")
    expect(search({ needle: "альфа" })).toEqual([])

    // A profile from before the name index: the tables are built in the background.
    f.service.stop()
    const raw = new Database(join(f.profile, "data/shared-files-index.db"))
    raw.exec("DROP TABLE shared_file_names; DROP TABLE shared_dir_names; DROP TABLE shared_dirs; DELETE FROM shared_files_meta WHERE key = 'names_index'")
    raw.close()
    const upgraded = await startServerSharedFiles(f.options)
    cleanup.push(async () => upgraded.stop())
    await vi.waitFor(() => expect(upgraded.catalog.ready()).toBe(true))
    expect(upgraded.catalog.searchNames({ needle: "отчёт", limit: 10 })).toHaveLength(1)
    expect(upgraded.catalog.searchNames({ needle: "альфа", limit: 10 })).toEqual([{ rootId: "workspaces", relativePath: "Проект Альфа", kind: "dir" }])
  })
  it("finds empty folders and folders holding only folders, after a full pass and after a scoped refresh", async () => {
    const f = await fixture()
    await mkdir(join(f.files, "library", "Счета 2026"), { recursive: true })
    await mkdir(join(f.files, "library", "Архив", "Годы", "2019"), { recursive: true })
    await f.service.index.reconcile()
    await vi.waitFor(() => expect(f.service.catalog.ready()).toBe(true))
    const search = (needle: string) => f.service.catalog.searchNames({ needle, limit: 50 })
    await vi.waitFor(() => expect(search("счета")).toEqual([{ rootId: "library", relativePath: "Счета 2026", kind: "dir" }]))
    expect(search("годы")).toEqual([{ rootId: "library", relativePath: "Архив/Годы", kind: "dir" }])
    expect(search("2019")).toEqual([{ rootId: "library", relativePath: "Архив/Годы/2019", kind: "dir" }])
    // A folder made (or renamed) by the file manager: its path is refreshed on its own.
    await mkdir(join(f.files, "library", "Новые договоры"))
    await f.service.index.refresh([{ rootId: "library", relativePath: "Новые договоры" }])
    await vi.waitFor(() => expect(search("договоры")).toEqual([{ rootId: "library", relativePath: "Новые договоры", kind: "dir" }]))
  })
  it("does not load rows below ignored directories and drops them (and stale tombstones) from the index file in the background", async () => {
    const f = await fixture()
    await writeFile(join(f.files, "library", "keep.txt"), "keep")
    await f.service.index.reconcile()
    f.service.stop()
    const stored = new Database(join(f.profile, "data/shared-files-index.db"))
    const digest = "a".repeat(64)
    const insert = stored.prepare("INSERT INTO shared_files (id, root_id, relative_path, state, identity, size, sha256, version, stat_token) VALUES (?, ?, ?, ?, ?, 1, ?, ?, NULL)")
    const rows: Array<[string, string, string]> = [
      ["workspaces", "browser/chromium-src/base/a.cc", "present"], ["workspaces", "proj/.claude/worktrees/w1/src/b.ts", "present"],
      ["workspaces", "app/node_modules/x/index.js", "missing"], ["workspaces", "app/.pytest_cache/v/c", "missing"], ["workspaces", "app/real-but-gone.txt", "missing"],
    ]
    rows.forEach(([root, path, state], index) => insert.run(`00000000-0000-4000-8000-00000000000${index}`, root, path, state, `1:${900 + index}:0`, digest, digest))
    stored.prepare("INSERT INTO shared_dirs (root_id, relative_path) VALUES ('workspaces', 'browser/chromium-src/base'), ('workspaces', 'app/node_modules'), ('workspaces', 'app')").run()
    stored.close()
    const messages: string[] = []
    const restarted = await startServerSharedFiles({ ...f.options, purgeDelayMs: 0, log: (message) => messages.push(message) })
    // Not loaded: only the library file and the ordinary tombstone are held.
    expect(restarted.index.snapshot().map((r) => r.relativePath).sort()).toEqual(["app/real-but-gone.txt", "keep.txt"])
    expect(messages.some((message) => /4 stored rows lie below ignored directories/.test(message))).toBe(true)
    const check = new Database(join(f.profile, "data/shared-files-index.db"), { readonly: true })
    try {
      await vi.waitFor(() => {
        expect((check.prepare("SELECT relative_path FROM shared_files ORDER BY relative_path").all() as Array<{ relative_path: string }>).map((r) => r.relative_path))
          .toEqual(["app/real-but-gone.txt", "keep.txt"])
        expect((check.prepare("SELECT relative_path FROM shared_dirs ORDER BY relative_path").all() as Array<{ relative_path: string }>).map((r) => r.relative_path)).toEqual(["app"])
        expect(JSON.parse((check.prepare("SELECT value FROM shared_files_meta WHERE key = 'ignore_purge'").get() as { value: string }).value)).toMatchObject({ done: true, deleted: 6 })
      }, { timeout: 5000, interval: 25 })
    } finally { check.close(); restarted.stop() }
  })

})
