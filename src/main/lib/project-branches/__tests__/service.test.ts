import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { branchSource } from "../../../../shared/project-branches"
import type { CodeItem, CodeSnapshot } from "../../../../shared/structure"
import { loadSnapshot, saveSnapshot } from "../../structure/kv-store"
import { forgetBranchList, listProjectBranches } from "../list"
import { forgetRepoRoots } from "../repo-root"
import * as branches from "../service"
import { loadBranchMeta } from "../store"
import { git, makeFixture, write, type Fixture } from "./helpers"

let f: Fixture
beforeEach(() => { f = makeFixture() })
afterEach(() => {
  for (const dir of [f.root, f.extra]) rmSync(dir, { recursive: true, force: true })
  forgetBranchList()
  forgetRepoRoots()
})

const snap = (source: string, root: string, items: Partial<CodeItem>[]): CodeSnapshot => ({
  v: 1, source, root, extractedAt: 1_800_000_000_000, durationMs: 1, filesScanned: 1, stacks: ["flask"], truncated: false, warnings: [],
  items: items.map((i) => ({ kind: "endpoint", name: "x", evidence: [{ file: "a.py", line: 1 }], confidence: "exact", origin: "extractor", ...i }) as CodeItem),
})
const ep = (path: string, summary?: string): Partial<CodeItem> => ({ key: `endpoint:GET ${path}`, name: `GET ${path}`, method: "GET", path, ...(summary ? { summary } : {}) })
const tb = (name: string): Partial<CodeItem> => ({ key: `table:${name}`, kind: "table", name })

describe("list", () => {
  it("lists the main checkout first, then each worktree with its facts, joined with chats, tasks and apply records", async () => {
    f.applied.add("chat-design")
    const list = await branches.list("p", f.deps)
    expect(list.hasRepo).toBe(true)
    expect(list.repoRoot).toBe(f.code)
    expect(list.mainBranch).toBe("beta")
    expect(list.branches.map((b) => b.id)).toEqual(["main", "worktrees-design", "worktrees-old"])
    const [main, design, old] = list.branches
    expect(main).toMatchObject({ isPrimary: true, role: "main", branch: "beta", owner: null, ahead: null, behind: null, relDir: "code", repo: "code" })
    expect(design).toMatchObject({ isPrimary: false, role: "feature", branch: "design", ahead: 1, behind: 0, dirty: true, applied: true, relDir: "worktrees/design", detached: false })
    expect(design!.changedFiles).toBe(2)
    expect(design!.owner).toEqual({ chatId: "chat-design", chatName: "Дизайн", taskId: "task-1", taskTitle: "Новый дизайн", taskStatus: "done" })
    expect(design!.lastCommitAt).toBeGreaterThan(0)
    expect(old).toMatchObject({ detached: true, branch: null, role: "unknown", ahead: 0, behind: 0, dirty: false, owner: null, applied: false })
  })

  it("counts commits the main checkout has that a branch lacks", async () => {
    write(f.code, "later.txt", "x")
    git(f.code, "add", "-A")
    git(f.code, "commit", "-qm", "later")
    forgetBranchList()
    const old = (await branches.list("p", f.deps)).branches.find((b) => b.id === "worktrees-old")!
    expect(old).toMatchObject({ ahead: 0, behind: 1 })
  })

  it("a chat is matched by folder first, and by branch name when its folder is not a worktree here", async () => {
    f.chats.push({ id: "chat-old", name: "Старое", worktreePath: "/elsewhere", branch: "design" })
    f.chats[0]!.worktreePath = null
    f.chats[0]!.branch = null
    f.tasks["chat-old"] = { id: "t2", title: "T", status: "running" }
    const design = (await branches.list("p", f.deps)).branches.find((b) => b.branch === "design")!
    expect(design.owner?.chatId).toBe("chat-old")
    expect(design.owner?.taskStatus).toBe("running")
  })

  it("is empty for a project with no git repository and for an unknown project", async () => {
    const none = await branches.list("p", { ...f.deps, project: () => ({ id: "p", name: "n", path: f.extra }) })
    expect(none).toMatchObject({ hasRepo: false, branches: [] })
    forgetBranchList()
    expect((await branches.list("nope", f.deps)).hasRepo).toBe(false)
  })

  it("is cached for a few seconds, and a write drops the cache", async () => {
    const first = await branches.list("p", f.deps)
    expect(await branches.list("p", f.deps)).toBe(first)
    await branches.setMeta("p", "worktrees-design", { label: "дизайн" }, f.deps)
    expect(await branches.list("p", f.deps)).not.toBe(first)
  })

  it("answers an expired list at once and has the new one the next time", async () => {
    let now = f.deps.now()
    const deps = { ...f.deps, now: () => now }
    const first = await branches.list("p", deps)
    git(f.design, "add", "-A")
    git(f.design, "commit", "-qm", "more")
    now += 5 * 60_000
    expect(await branches.list("p", deps)).toBe(first)
    const next = await listProjectBranches("p", deps)
    const design = next.branches.find((b) => b.branch === "design")!
    expect(design).toMatchObject({ ahead: 2, dirty: false, changedFiles: 2 })
    expect(await branches.list("p", deps)).toEqual(next)
  })
})

describe("setMeta", () => {
  it("keeps the owner's label, purpose and role; clears with null", async () => {
    const r = await branches.setMeta("p", "worktrees-design", { label: "дизайн", purpose: "новая главная", role: "experiment" }, f.deps)
    expect(r.ok && r.branch).toMatchObject({ label: "дизайн", purpose: "новая главная", role: "experiment" })
    expect(loadBranchMeta("p", f.kv)["worktrees-design"]).toMatchObject({ label: "дизайн", role: "experiment" })
    const cleared = await branches.setMeta("p", "worktrees-design", { label: null, purpose: null }, f.deps)
    expect(cleared.ok && cleared.branch).toMatchObject({ label: null, purpose: null, role: "experiment" })
  })

  it("the main checkout is always «main»: its role cannot be changed, its words can", async () => {
    const r = await branches.setMeta("p", "main", { role: "archive", label: "сайт" }, f.deps)
    expect(r.ok && r.branch).toMatchObject({ role: "main", label: "сайт" })
  })

  it("refuses an unknown branch", async () => {
    expect(await branches.setMeta("p", "ghost", { label: "x" }, f.deps)).toEqual({ ok: false, code: "not-found" })
  })
})

describe("compare", () => {
  it("gives the git counts, and says which side was not read by the structure scan", async () => {
    const r = await branches.compare("p", "worktrees-design", f.deps)
    expect(r.ok && r.compare).toMatchObject({ ahead: 1, behind: 0, files: 2, structure: null, unread: ["main", "branch"] })
  })

  it("counts the actions and tables a branch adds, drops and changes against main", async () => {
    saveSnapshot("p", snap("main", f.code, [ep("/a"), ep("/b", "old text"), ep("/gone"), tb("orders"), tb("old_table")]), f.kv)
    let r = await branches.compare("p", "worktrees-design", f.deps)
    expect(r.ok && r.compare.unread).toEqual(["branch"])
    saveSnapshot("p", snap(branchSource("worktrees-design"), f.design, [ep("/a"), ep("/b", "new text"), ep("/new1"), ep("/new2"), tb("orders"), tb("fresh")]), f.kv)
    r = await branches.compare("p", "worktrees-design", f.deps)
    expect(r.ok && r.compare.structure).toEqual({ endpoints: { added: 2, removed: 1, changed: 1 }, tables: { added: 1, removed: 1, changed: 0 } })
    expect(r.ok && r.compare.unread).toEqual([])
  })

  it("the same keys with and without a service prefix count as the same action", async () => {
    saveSnapshot("p", snap("main", f.code, [{ ...ep("/a"), key: "endpoint:code/GET /a" }]), f.kv)
    saveSnapshot("p", snap(branchSource("worktrees-old"), f.old, [ep("/a")]), f.kv)
    const r = await branches.compare("p", "worktrees-old", f.deps)
    expect(r.ok && r.compare.structure?.endpoints).toEqual({ added: 0, removed: 0, changed: 0 })
  })
})

describe("create", () => {
  it("makes a linked worktree on a new branch outside the project folder and labels it", async () => {
    const r = await branches.create("p", { name: "try-checkout", label: "оформление заказа", purpose: "проба" }, f.deps)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.branch).toMatchObject({ branch: "try-checkout", label: "оформление заказа", purpose: "проба", isPrimary: false, ahead: 0 })
    expect(r.branch.dir.startsWith(f.extra)).toBe(true)
    expect(existsSync(join(r.branch.dir, "app.txt"))).toBe(true)
    // the project folder and the main checkout are untouched
    expect(git(f.code, "status", "--porcelain")).toBe("")
    expect(git(f.code, "branch", "--list", "try-checkout")).toContain("try-checkout")
  })

  it("starts from the given branch", async () => {
    const r = await branches.create("p", { name: "from-design", from: "design" }, f.deps)
    expect(r.ok && existsSync(join(r.branch.dir, "design.txt"))).toBe(true)
  })

  it("refuses a name that is taken, a name git would not take, and a start point that is not there", async () => {
    expect(await branches.create("p", { name: "design" }, f.deps)).toMatchObject({ ok: false, code: "exists" })
    expect(await branches.create("p", { name: "beta" }, f.deps)).toMatchObject({ ok: false, code: "exists" })
    for (const name of ["bad name", "a..b", "-x", "x.lock", "x/"]) expect(await branches.create("p", { name }, f.deps)).toMatchObject({ ok: false, code: "invalid" })
    expect(await branches.create("p", { name: "ok", from: "no-such-branch" }, f.deps)).toMatchObject({ ok: false, code: "invalid" })
  })
})

describe("remove", () => {
  it("needs the confirmation, never removes the main checkout, refuses a dirty folder and a running task", async () => {
    expect(await branches.remove("p", "worktrees-old", false, f.deps)).toEqual({ ok: false, code: "unconfirmed" })
    expect(await branches.remove("p", "main", true, f.deps)).toEqual({ ok: false, code: "primary" })
    expect(await branches.remove("p", "worktrees-design", true, f.deps)).toEqual({ ok: false, code: "dirty" })
    expect(existsSync(f.design)).toBe(true)
    // clean now, but a task still works in it
    rmSync(join(f.design, "wip.txt"))
    f.tasks["chat-design"] = { id: "task-1", title: "T", status: "running" }
    expect(await branches.remove("p", "worktrees-design", true, f.deps)).toEqual({ ok: false, code: "in-use" })
    expect(existsSync(f.design)).toBe(true)
    expect(await branches.remove("p", "ghost", true, f.deps)).toEqual({ ok: false, code: "not-found" })
  })

  it("removes the folder, keeps the branch and its commits, and forgets the label and the scan", async () => {
    rmSync(join(f.design, "wip.txt"))
    await branches.setMeta("p", "worktrees-design", { label: "дизайн" }, f.deps)
    saveSnapshot("p", snap(branchSource("worktrees-design"), f.design, [ep("/a")]), f.kv)
    const r = await branches.remove("p", "worktrees-design", true, f.deps)
    expect(r).toEqual({ ok: true, id: "worktrees-design", branch: "design" })
    expect(existsSync(f.design)).toBe(false)
    expect(git(f.code, "branch", "--list", "design")).toContain("design")
    expect(loadBranchMeta("p", f.kv)["worktrees-design"]).toBeUndefined()
    expect(loadSnapshot("p", branchSource("worktrees-design"), f.kv)).toBeNull()
    expect((await branches.list("p", f.deps)).branches.map((b) => b.id)).toEqual(["main", "worktrees-old"])
  })
})

describe("merge into main", () => {
  it("previews the files and whether uncommitted work is saved first", async () => {
    const r = await branches.mergePreview("p", "worktrees-design", f.deps)
    expect(r.ok && r.preview).toMatchObject({ ok: true, code: "ready", into: "beta", branch: "design", uncommitted: true })
    expect(r.ok && r.preview.files.sort()).toEqual(["design.txt", "wip.txt"])
  })

  it("says why it cannot: the main checkout itself, a detached folder, nothing to merge, a dirty main checkout", async () => {
    const code = async (id: string) => { const r = await branches.mergePreview("p", id, f.deps); return r.ok ? r.preview.code : r.code }
    expect(await code("main")).toBe("primary")
    expect(await code("worktrees-old")).toBe("no-branch")
    const made = await branches.create("p", { name: "empty-one" }, f.deps)
    expect(made.ok && (await code(made.branch.id))).toBe("nothing")
    write(f.code, "dirty.txt", "x")
    forgetBranchList()
    expect(await code("worktrees-design")).toBe("main-dirty")
  })

  it("needs the confirmation, then merges with a merge commit and saves the uncommitted work on the branch first", async () => {
    expect(await branches.merge("p", "worktrees-design", false, f.deps)).toEqual({ ok: false, code: "unconfirmed" })
    expect(existsSync(join(f.code, "design.txt"))).toBe(false)
    let moved = 0
    const r = await branches.merge("p", "worktrees-design", true, { ...f.deps, onMainMoved: () => void moved++ })
    expect(r.ok && r.outcome.merged).toBe(true)
    expect(moved).toBe(1)
    expect(readFileSync(join(f.code, "design.txt"), "utf8")).toBe("design\n")
    expect(readFileSync(join(f.code, "wip.txt"), "utf8")).toBe("not committed\n")
    expect(git(f.code, "log", "--merges", "--format=%s", "-1")).toMatch(/design/)
    expect(git(f.design, "status", "--porcelain")).toBe("")
  })

  it("a conflict is aborted and the main checkout stays as it was", async () => {
    write(f.design, "app.txt", "design side\n")
    git(f.design, "commit", "-qam", "edit app")
    write(f.code, "app.txt", "main side\n")
    git(f.code, "commit", "-qam", "main edit")
    forgetBranchList()
    const preview = await branches.mergePreview("p", "worktrees-design", f.deps)
    expect(preview.ok && preview.preview).toMatchObject({ ok: false, code: "conflict", conflicts: ["app.txt"] })
    const r = await branches.merge("p", "worktrees-design", true, f.deps)
    expect(r.ok && r.outcome).toMatchObject({ merged: false, reason: "conflict", conflicts: ["app.txt"] })
    expect(git(f.code, "status", "--porcelain")).toBe("")
    expect(readFileSync(join(f.code, "app.txt"), "utf8")).toBe("main side\n")
  })

  it("the main checkout cannot be merged into itself", async () => {
    expect(await branches.merge("p", "main", true, f.deps)).toEqual({ ok: false, code: "primary" })
  })
})
