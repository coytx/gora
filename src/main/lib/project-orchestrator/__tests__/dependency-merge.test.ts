import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { describeDependencyMerge, mergeDependencyWork } from "../git"

let root = ""
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", ...args], { cwd, encoding: "utf8" }).trim()

function worktree(branch: string): string {
  const path = join(root, `wt-${branch}`)
  git(join(root, "main"), "worktree", "add", "-b", branch, path)
  return path
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gora-depmerge-"))
  const main = join(root, "main")
  execFileSync("git", ["init", "-b", "trunk", main])
  writeFileSync(join(main, "a.txt"), "base\n")
  git(main, "add", "."); git(main, "commit", "-m", "base")
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("a dependent task starts on its prerequisites' finished work", () => {
  it("merges a prerequisite's branch into the task's own worktree and leaves the main branch alone", async () => {
    const dep = worktree("dep-api")
    writeFileSync(join(dep, "api.txt"), "api\n")
    git(dep, "add", "."); git(dep, "commit", "-m", "api")
    const task = worktree("task-ui")
    const result = await mergeDependencyWork(task, [{ title: "API", branch: "dep-api", worktreePath: dep }])
    expect(result).toEqual({ merged: ["API"], failed: [], autoCommitted: [], uncommitted: [], withoutBranch: [] })
    expect(readFileSync(join(task, "api.txt"), "utf8")).toBe("api\n")
    expect(existsSync(join(root, "main", "api.txt"))).toBe(false)
    // A task still at the base just takes the prerequisite's commits (a fast-forward).
    expect(git(task, "log", "-1", "--format=%s")).toBe("api")
    expect(describeDependencyMerge(result)).toContain('merged into this worktree: "API". Build on it.')
  })

  it("aborts a conflicting merge, leaves the worktree clean and says which branch to merge by hand", async () => {
    const dep = worktree("dep-conflict")
    writeFileSync(join(dep, "a.txt"), "from dep\n")
    git(dep, "add", "."); git(dep, "commit", "-m", "dep a")
    const task = worktree("task-conflict")
    writeFileSync(join(task, "a.txt"), "from task\n")
    git(task, "add", "."); git(task, "commit", "-m", "task a")
    const result = await mergeDependencyWork(task, [{ title: "Conflicting", branch: "dep-conflict", worktreePath: dep }])
    expect(result.merged).toEqual([])
    expect(result.failed).toEqual([expect.objectContaining({ title: "Conflicting", branch: "dep-conflict" })])
    expect(git(task, "status", "--porcelain")).toBe("")
    expect(readFileSync(join(task, "a.txt"), "utf8")).toBe("from task\n")
    expect(describeDependencyMerge(result)).toContain("git merge dep-conflict yourself")
  })

  it("commits a finished prerequisite's leftover edits first, so the merge carries them and no blocker is reported", async () => {
    const dep = worktree("dep-dirty")
    writeFileSync(join(dep, "dirty.txt"), "not committed\n")
    const task = worktree("task-dirty")
    const result = await mergeDependencyWork(task, [
      { title: "Dirty", branch: "dep-dirty", worktreePath: dep },
      { title: "In the project folder", branch: null, worktreePath: null },
    ])
    expect(result.merged).toEqual(["Dirty"])
    expect(result.autoCommitted).toEqual(["Dirty"])
    expect(result.uncommitted).toEqual([])
    expect(result.withoutBranch).toEqual(["In the project folder"])
    expect(git(dep, "status", "--porcelain")).toBe("")
    expect(git(dep, "log", "-1", "--format=%s")).toContain("task: Dirty")
    expect(readFileSync(join(task, "dirty.txt"), "utf8")).toBe("not committed\n")
    const note = describeDependencyMerge(result)!
    expect(note).toContain("were committed on its branch")
    expect(note).not.toContain("left uncommitted changes")
    expect(note).toContain("worked without a branch of its own")
    expect(describeDependencyMerge({ merged: [], failed: [], autoCommitted: [], uncommitted: [], withoutBranch: [] })).toBeNull()
  })

  it("leaves Gora's own folder and untracked install lockfiles out of the commit", async () => {
    const dep = worktree("dep-gora")
    mkdirSync(join(dep, ".gora"))
    writeFileSync(join(dep, ".gora", "state.json"), "{}\n")
    writeFileSync(join(dep, "package-lock.json"), "{}\n")
    writeFileSync(join(dep, "feature.txt"), "real work\n")
    const task = worktree("task-gora")
    const result = await mergeDependencyWork(task, [{ title: "Gora files", branch: "dep-gora", worktreePath: dep }])
    expect(result.autoCommitted).toEqual(["Gora files"])
    const files = git(dep, "show", "--name-only", "--format=", "HEAD").split("\n")
    expect(files).toEqual(["feature.txt"])
    expect(existsSync(join(task, ".gora"))).toBe(false)
    expect(existsSync(join(task, "package-lock.json"))).toBe(false)
  })

  it("does not commit when only Gora's own files are left over", async () => {
    const dep = worktree("dep-only-gora")
    mkdirSync(join(dep, ".gora"))
    writeFileSync(join(dep, ".gora", "x.json"), "{}\n")
    const before = git(dep, "rev-parse", "HEAD")
    const task = worktree("task-only-gora")
    const result = await mergeDependencyWork(task, [{ title: "Only gora", branch: "dep-only-gora", worktreePath: dep }])
    expect(result.autoCommitted).toEqual([])
    expect(result.uncommitted).toEqual([])
    expect(git(dep, "rev-parse", "HEAD")).toBe(before)
  })

  it("refuses to commit env files, key files, symlinks and huge files: nothing is committed, the work is reported uncommitted", async () => {
    const cases: Array<[string, (dep: string) => void]> = [
      ["env", (dep) => writeFileSync(join(dep, ".env.local"), "TOKEN=1\n")],
      ["key", (dep) => writeFileSync(join(dep, "server.pem"), "-----\n")],
      ["link", (dep) => symlinkSync("/etc/hostname", join(dep, "node_modules"))],
      ["big", (dep) => writeFileSync(join(dep, "blob.bin"), Buffer.alloc(6 * 1024 * 1024))],
    ]
    for (const [name, make] of cases) {
      const dep = worktree(`dep-unsafe-${name}`)
      writeFileSync(join(dep, "work.txt"), "work\n")
      make(dep)
      const before = git(dep, "rev-parse", "HEAD")
      const task = worktree(`task-unsafe-${name}`)
      const result = await mergeDependencyWork(task, [{ title: `Unsafe ${name}`, branch: `dep-unsafe-${name}`, worktreePath: dep }])
      expect(result.autoCommitted, name).toEqual([])
      expect(result.uncommitted, name).toEqual([{ title: `Unsafe ${name}`, worktreePath: dep }])
      expect(git(dep, "rev-parse", "HEAD"), name).toBe(before)
      // unstaged again, so the owner's index is not left half-prepared
      expect(git(dep, "diff", "--cached", "--name-only"), name).toBe("")
    }
  })

  it("does not commit under a prerequisite that still has a live run", async () => {
    const dep = worktree("dep-live")
    writeFileSync(join(dep, "wip.txt"), "in progress\n")
    const before = git(dep, "rev-parse", "HEAD")
    const task = worktree("task-live")
    const result = await mergeDependencyWork(task, [{ title: "Live", branch: "dep-live", worktreePath: dep, live: true }])
    expect(result.autoCommitted).toEqual([])
    expect(result.uncommitted).toEqual([{ title: "Live", worktreePath: dep }])
    expect(git(dep, "rev-parse", "HEAD")).toBe(before)
  })

  it("does not hang or fail on a pre-commit hook: the commit skips hooks", async () => {
    const dep = worktree("dep-hook")
    const hooks = git(dep, "rev-parse", "--git-path", "hooks")
    const hookDir = hooks.startsWith("/") ? hooks : join(dep, hooks)
    mkdirSync(hookDir, { recursive: true })
    writeFileSync(join(hookDir, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    writeFileSync(join(dep, "hooked.txt"), "x\n")
    const task = worktree("task-hook")
    const result = await mergeDependencyWork(task, [{ title: "Hooked", branch: "dep-hook", worktreePath: dep }])
    expect(result.autoCommitted).toEqual(["Hooked"])
  })

  it("still reports uncommitted work when committing it fails", () => {
    const note = describeDependencyMerge({ merged: [], failed: [], autoCommitted: [], uncommitted: [{ title: "Stuck", worktreePath: "/x" }], withoutBranch: [] })
    expect(note).toContain("left uncommitted changes in /x")
  })
})
