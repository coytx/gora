/** The steps of `jobs.*` with the switch `jobs` off and on, with the real `gora-core` (`GORA_CORE_BIN`). */
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { createFileManager } from "../../../../server/file-manager/core"
import { createFileJobs, type FileJob, type FileJobs } from "../../../../server/file-manager/jobs"
import { readZipDirectory } from "../../../../server/file-manager/zip"
import { getWorktreeDiff } from "../../git/worktree"
import { realDeps } from "../../janitor/service"
import { provisionNodeModules } from "../../project-workspace/node-modules"
import { resetNativeHealth } from "../health"
import { nativeCore, setNativeCoreForTests } from "../index"
import { NativeSupervisor } from "../supervisor"

const binary = process.env.GORA_CORE_BIN
const roots: string[] = []
let calls: string[] = []

beforeEach(() => {
  resetNativeHealth()
  const supervisor = new NativeSupervisor({ log: () => {} })
  const send = supervisor.call.bind(supervisor)
  calls = []
  vi.spyOn(supervisor, "call").mockImplementation((method, ...rest) => { calls.push(method); return send(method, ...rest) })
  setNativeCoreForTests(supervisor)
})
afterEach(async () => {
  await nativeCore().stop()
  setNativeCoreForTests(null)
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const mode = (value: "off" | "on") => vi.stubEnv("GORA_NATIVE", value)
const temp = async () => { const root = await mkdtemp(join(tmpdir(), "gora-jobs-native-")); roots.push(root); return root }

/** Every entry below `dir`: what it is, its mode and its content. */
async function listing(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (at: string) => {
    for (const name of (await readdir(at)).sort()) {
      const full = join(at, name), info = await lstat(full)
      const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file"
      out.push(`${relative(dir, full)} ${kind} ${(info.mode & 0o777).toString(8)} ${kind === "file" ? (await readFile(full)).toString("base64").slice(0, 80) + info.size : ""}`)
      if (kind === "dir") await walk(full)
    }
  }
  await walk(dir)
  return out
}

async function drive() {
  const root = await temp()
  const files = join(root, "files"), library = join(files, "library")
  await mkdir(join(library, "Фото", "вложенная", "пустая"), { recursive: true })
  await mkdir(join(files, "workspaces"), { recursive: true })
  await writeFile(join(library, "Фото", "a.txt"), "альфа\n".repeat(1000))
  await writeFile(join(library, "Фото", "вложенная", "b.bin"), Buffer.alloc(3 * 1024 * 1024, 5))
  await writeFile(join(library, "Фото", ".env"), "SECRET=1")
  await writeFile(join(library, "Фото", "run.sh"), "#!/bin/sh\n")
  await chmod(join(library, "Фото", "run.sh"), 0o755)
  await symlink("/etc/passwd", join(library, "Фото", "link"))
  await writeFile(join(library, "plain.txt"), "not a zip")
  await writeFile(join(library, "not.zip"), "not a zip")
  const changed: string[] = []
  const fm = createFileManager({ filesRoot: files, roots: [{ id: "library", label: "L" }, { id: "workspaces", label: "W" }], onMutation: (paths) => changed.push(...paths) })
  return { files, library, fm, changed }
}

const finished = async (jobs: FileJobs, job: FileJob) => {
  await vi.waitFor(() => expect(jobs.get(job.id)!.state).not.toBe("running"), { timeout: 60_000, interval: 10 })
  return jobs.get(job.id)!
}
const outcome = (job: FileJob) => ({ state: job.state, title: job.title, done: job.done, total: job.total, files: job.files, skipped: job.skipped, error: job.error, result: job.result && { ...job.result, mtimeMs: 0 } })

describe.skipIf(!binary)("jobs in gora-core", () => {
  it("compresses, extracts and counts a folder as TypeScript does", async () => {
    const runs = []
    for (const value of ["off", "on"] as const) {
      mode(value)
      const f = await drive()
      const jobs = createFileJobs(f.fm)
      const zipped = await finished(jobs, await jobs.compress({ paths: ["library/Фото", "library/plain.txt"], name: "Архив" }))
      const entries = (await readZipDirectory(join(f.library, "Архив.zip"), { maxEntries: 1000 })).map((e) => [e.name, e.directory, e.size, e.mode === null ? null : e.mode & 0o777]).sort()
      const unpacked = await finished(jobs, await jobs.extract({ path: "library/Архив.zip" }))
      const again = await finished(jobs, await jobs.extract({ path: "library/Архив.zip" }))
      const bad = await finished(jobs, await jobs.extract({ path: "library/not.zip" }))
      await jobs.du({ path: "library/Фото" })
      await vi.waitFor(async () => expect((await jobs.du({ path: "library/Фото" })).state).toBe("done"), { timeout: 30_000, interval: 10 })
      const size = await jobs.du({ path: "library/Фото" })
      const sized = { ...outcome(zipped), result: zipped.result && { ...zipped.result, size: 0, mtimeMs: 0 } }
      runs.push({
        zipped: sized, entries, unpacked: outcome(unpacked), again: outcome(again), bad: outcome(bad),
        size: [size.size, size.files, size.dirs], tree: (await listing(f.library)).filter((line) => !line.startsWith("Архив.zip ")),
        told: [...new Set(f.changed)].sort(),
      })
    }
    expect(runs[1]).toEqual(runs[0])
    expect(calls).toEqual(expect.arrayContaining(["jobs.compress", "jobs.extract", "jobs.du"]))
  })

  it("leaves no half folder when the sidecar is killed in the middle of an extract", async () => {
    mode("off")
    const f = await drive()
    const many = join(f.library, "many")
    await mkdir(many)
    for (let i = 0; i < 3000; i++) await writeFile(join(many, `f${i}`), `${i}`.padEnd(65_536, "y"))
    const jobs = createFileJobs(f.fm)
    await finished(jobs, await jobs.compress({ paths: ["library/many"] }))
    await rm(many, { recursive: true })
    mode("on")
    const job = await jobs.extract({ path: "library/many.zip" })
    await vi.waitFor(async () => {
      const staged = (await readdir(f.library)).find((name) => name.startsWith(".gora-extract-"))
      expect((await readdir(join(f.library, staged!))).length).toBeGreaterThan(0)
    }, { timeout: 30_000, interval: 2 })
    const pid = nativeCore().state().pid
    if (pid) process.kill(pid, "SIGKILL")
    const ended = await finished(jobs, job)
    const visible = (await readdir(f.library)).filter((name) => !name.startsWith(".gora-"))
    if (ended.state === "done") expect((await readdir(many)).length).toBe(3000)
    else expect(visible).not.toContain("many")
    expect(ended.state).toBe("failed")
    console.log(`kill during extract: job ${ended.state} after ${ended.files} files, staging left: ${(await readdir(f.library)).filter((name) => name.startsWith(".gora-")).length}`)
    const retried = await finished(jobs, await jobs.extract({ path: "library/many.zip" }))
    expect(retried.state).toBe("done")
    expect(retried.files).toBe(3000)
  })

  it("starts no second job in TypeScript when the server stops in the middle of one", async () => {
    mode("on")
    const d = await drive()
    // still being zipped when the sidecar is stopped
    await writeFile(join(d.library, "Фото", "big.bin"), randomBytes(160 * 1024 * 1024))
    const jobs = createFileJobs(d.fm)
    const job = await jobs.compress({ paths: ["library/Фото"] })
    await vi.waitFor(() => expect(jobs.get(job.id)!.done).toBeGreaterThan(0), { timeout: 30_000, interval: 5 })
    await nativeCore().stop()
    expect((await finished(jobs, job)).state).toBe("failed")
    expect((await readdir(d.library)).filter((name) => name.startsWith("Фото") && name.endsWith(".zip")).length).toBeLessThanOrEqual(1)
  })

  it("deletes and scans for the janitor as TypeScript does, never following a link", async () => {
    const runs = []
    for (const value of ["off", "on"] as const) {
      mode(value)
      const root = await temp()
      await mkdir(join(root, "keep"))
      await writeFile(join(root, "keep", "file"), "outside")
      await mkdir(join(root, "gone", "a", "b"), { recursive: true })
      await writeFile(join(root, "gone", "a", "b", "c"), "12345")
      await symlink(join(root, "keep"), join(root, "gone", "a", "out"))
      await symlink(join(root, "keep"), join(root, "alias"))
      const deps = realDeps()
      const scan = await deps.scanArtifact(join(root, "gone"))
      await deps.rm(join(root, "gone"))
      await deps.rm(join(root, "alias"))
      const missing = await (async () => deps.rm(join(root, "never")))().then(() => "removed", (error: { code?: string }) => (error.code ? "refused" : "failed"))
      runs.push({ bytes: scan.bytes, recent: Date.now() - scan.newestAt < 60_000, missing, left: await listing(root) })
    }
    expect(runs[1]).toEqual(runs[0])
    expect(runs[0]!.missing).toBe("refused")
    expect(calls).toEqual(expect.arrayContaining(["jobs.scanArtifact", "jobs.removeTree"]))
  })

  const project = async () => {
    const root = await temp()
    const repo = join(root, "repo")
    for (const folder of ["node_modules/.bin", "node_modules/pkg", "node_modules/esbuild", "node_modules/.cache/x", "packages/ui/node_modules/dep"]) await mkdir(join(repo, folder), { recursive: true })
    await writeFile(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1")
    await writeFile(join(repo, "node_modules", "esbuild", "bin"), "native")
    await writeFile(join(repo, "node_modules", ".cache", "x", "y"), "cache")
    await symlink("../pkg/index.js", join(repo, "node_modules", ".bin", "pkg"))
    await writeFile(join(repo, "packages", "ui", "node_modules", "dep", "a.js"), "1")
    return { root, repo }
  }

  it("copies node_modules into a worktree as TypeScript does, and finishes after a killed sidecar", async () => {
    const runs = []
    for (const value of ["off", "on"] as const) {
      mode(value)
      const { root, repo } = await project()
      const worktree = join(root, "worktree")
      await mkdir(join(worktree, "packages", "ui"), { recursive: true })
      const result = await provisionNodeModules(worktree, repo)
      runs.push({ result, tree: await listing(worktree), inode: (await lstat(join(worktree, "node_modules", "pkg", "index.js"))).ino === (await lstat(join(repo, "node_modules", "pkg", "index.js"))).ino })
    }
    expect(runs[1]).toEqual(runs[0])
    expect(calls).toContain("jobs.nodeModules")

    const { root, repo } = await project()
    for (let i = 0; i < 4000; i++) await writeFile(join(repo, "node_modules", "pkg", `f${i}`), "x")
    const worktree = join(root, "worktree")
    await mkdir(join(worktree, "packages", "ui"), { recursive: true })
    const copy = provisionNodeModules(worktree, repo)
    await new Promise((done) => setTimeout(done, 30))
    const pid = nativeCore().state().pid
    if (pid) process.kill(pid, "SIGKILL")
    const result = await copy
    expect(result.folders.map((folder) => folder.path).sort()).toEqual(["node_modules", "packages/ui/node_modules"])
    expect(result.folders.every((folder) => folder.mode !== "symlink" && folder.mode !== "none")).toBe(true)
    expect((await readdir(join(worktree, "node_modules", "pkg"))).length).toBe(4001)
    expect((await readdir(worktree)).filter((name) => name.endsWith(".gora-tmp"))).toEqual([])
  })

  it("gives the same diff of untracked files as TypeScript does", async () => {
    const repo = await temp()
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" })
    git("init", "-q")
    await writeFile(join(repo, "tracked.txt"), "one\n")
    git("add", ".")
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init")
    await mkdir(join(repo, "new dir"), { recursive: true })
    await writeFile(join(repo, "tracked.txt"), "two\n")
    await writeFile(join(repo, "new dir", "файл с пробелом.txt"), "a\nb")
    await writeFile(join(repo, "empty"), "")
    await writeFile(join(repo, "bin"), Buffer.from([0, 1, 2, 3]))
    await writeFile(join(repo, "yarn.lock"), "lock")
    await writeFile(join(repo, "-dash"), "x\n")
    await writeFile(join(repo, "run.sh"), "#!/bin/sh\n")
    await chmod(join(repo, "run.sh"), 0o755)
    await symlink("tracked.txt", join(repo, "link"))
    for (let i = 0; i < 150; i++) await writeFile(join(repo, "new dir", `n${String(i).padStart(3, "0")}.ts`), `export const n = ${i}\n`)
    mode("off")
    const before = await getWorktreeDiff(repo)
    mode("on")
    const after = await getWorktreeDiff(repo)
    expect(after).toEqual(before)
    expect(before.diff).toContain("n149.ts")
    expect(calls).toContain("jobs.untrackedDiff")
  })
})
