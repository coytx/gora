import { afterEach, describe, expect, it } from "vitest"
import { mkdtemp, writeFile, readFile, readdir, open, rm } from "node:fs/promises"
import { spawn } from "node:child_process"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { createSharedFileIndex } from "../shared-files"
import { createPosixCommitter } from "../posix-commit"
const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
describe("POSIX writer arbitration for strict-locking Samba", () => {
  it("preserves later writes through an old open handle in a visible conflict copy while retaining the document identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "gora-posix-open-handle-")); temporary.push(root)
    const path = join(root, "file.txt"); await writeFile(path, "original")
    const index = createSharedFileIndex({ roots: [{ id: "workspaces", path: root, writable: true }], commitReplacement: createPosixCommitter({ helperPath: resolve("src/server/finder/posix-commit.py") }) })
    const [file] = await index.reconcile()
    const held = await open(path, "r+")
    try {
      const before = await index.readVersion(file.id)
      const replaced = await index.writeIfVersion(file.id, before.version, Buffer.from("new agent edit"))
      await held.truncate(0); await held.write(Buffer.from("late Finder edit"), 0, 16, 0); await held.sync()
      expect(await readFile(path, "utf8")).toBe("new agent edit")
      const conflict = (await readdir(root)).find(name => name.startsWith("Gora-conflict-"))
      expect(conflict).toBeDefined()
      expect(await readFile(join(root, conflict!), "utf8")).toBe("late Finder edit")
      expect(replaced.id).toBe(file.id)
      expect(replaced.relativePath).toBe("file.txt")
      const records = await index.reconcile()
      expect(records.find(row => row.id === file.id)?.relativePath).toBe("file.txt")
      expect(records.find(row => row.relativePath === conflict)?.id).not.toBe(file.id)
    } finally { await held.close() }
  })
  it("leaves the id at the document's path when the process dies between the swap and the index write", async () => {
    // the second name is longer than the 120 bytes the conflict copy keeps of it
    for (const name of ["file.txt", `${"д".repeat(100)}.txt`]) {
      const root = await mkdtemp(join(tmpdir(), "gora-posix-died-")); temporary.push(root)
      const path = join(root, name); await writeFile(path, "original")
      const roots = [{ id: "workspaces", path: root, writable: true }]
      const commit = createPosixCommitter({ helperPath: resolve("src/server/finder/posix-commit.py") })
      const index = createSharedFileIndex({ roots, commitReplacement: async (input) => { await commit(input); throw new Error("died here") } })
      const [file] = await index.reconcile()
      await expect(index.writeIfVersion(file.id, file.version, Buffer.from("saved"))).rejects.toThrow("died here")
      // after the restart: what was stored, and the disk as the save left it
      const restarted = createSharedFileIndex({ roots, initialRecords: index.snapshot() })
      const records = await restarted.reconcile()
      expect(records).toHaveLength(2)
      expect(records.find((row) => row.relativePath === name)).toMatchObject({ id: file.id, state: "present" })
      const copy = records.find((row) => row.relativePath.startsWith("Gora-conflict-"))!
      expect(copy).toMatchObject({ state: "present", sha256: file.sha256 })
      expect(copy.id).not.toBe(file.id)
      await rm(path)
      const after = createSharedFileIndex({ roots, initialRecords: index.snapshot() })
      expect((await after.reconcile()).find((row) => row.id === file.id)).toMatchObject({ relativePath: name, state: "missing" })
    }
  })
  it("atomically publishes under cooperating inode locks and rejects an existing writer lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "gora-posix-cas-")); temporary.push(root)
    const path = join(root, "file.txt"); await writeFile(path, "first")
    const index = createSharedFileIndex({ roots: [{ id: "workspaces", path: root, writable: true }], commitReplacement: createPosixCommitter({ helperPath: resolve("src/server/finder/posix-commit.py") }) })
    const [file] = await index.reconcile(), before = await index.readVersion(file.id)
    await index.writeIfVersion(file.id, before.version, Buffer.from("published"))
    expect(await readFile(path, "utf8")).toBe("published")
    const current = await index.readVersion(file.id)
    const child = spawn("/usr/bin/python3", ["-c", "import fcntl,sys,time; f=open(sys.argv[1],'r+'); fcntl.lockf(f,fcntl.LOCK_EX); print('ready',flush=True); time.sleep(10)", path], { stdio: ["ignore", "pipe", "ignore"] })
    try {
      await new Promise<void>((resolve, reject) => { child.once("error", reject); child.stdout.once("data", () => resolve()) })
      await expect(index.writeIfVersion(file.id, current.version, Buffer.from("blocked"))).rejects.toMatchObject({ code: "FILE_CONFLICT" })
      expect(await readFile(path, "utf8")).toBe("published")
    } finally { child.kill("SIGTERM"); await new Promise<void>((resolve) => child.once("close", () => resolve())) }
  })
})
