import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { acceptVersion, dirtyPaths, hasOwnCopy, inspectVersion, memoryVersionStore, RECENT_EDITS, rejectVersion, reopenVersion, type VersionTarget } from "../git"

let root = ""
let main = ""
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@localhost", ...args], { cwd, encoding: "utf8" }).trim()

function copy(name: string): VersionTarget {
  const path = join(root, `wt-${name}`)
  git(main, "worktree", "add", "-b", name, path)
  return { chatId: name, projectPath: main, worktreePath: path }
}
const write = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text)
const commit = (dir: string, message: string) => {
  git(dir, "add", ".")
  git(dir, "commit", "-m", message)
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gora-version-"))
  main = join(root, "main")
  execFileSync("git", ["init", "-b", "trunk", main])
  write(main, "index.html", "<h1>Menu</h1>\nHours\n")
  write(main, "style.css", "body {}\n")
  commit(main, "base")
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("what a chat's own copy changed", () => {
  it("is the main site for a chat without a copy of its own", async () => {
    const store = memoryVersionStore()
    for (const worktreePath of [null, main, join(root, "missing")]) {
      expect(hasOwnCopy({ projectPath: main, worktreePath })).toBe(false)
      const info = await inspectVersion({ chatId: "c", projectPath: main, worktreePath }, store)
      expect(info).toMatchObject({ state: "main", hasCopy: false, added: 0, removed: 0, behind: 0, mainBranch: "trunk" })
    }
  })

  it("counts committed, uncommitted and new files together, never Gora's own folder, and its fingerprint follows every edit", async () => {
    const store = memoryVersionStore()
    const chat = copy("count")
    expect((await inspectVersion(chat, store)).state).toBe("unchanged")
    write(chat.worktreePath!, "index.html", "<h1>Menu</h1>\nHours\nAbout us\nContacts\n")
    commit(chat.worktreePath!, "about")
    write(chat.worktreePath!, "style.css", "body { color: red }\n")
    write(chat.worktreePath!, "contacts.html", "a\nb\nc\n")
    mkdirSync(join(chat.worktreePath!, ".gora"))
    write(chat.worktreePath!, ".gora/preview.json", "{}\n")
    const first = await inspectVersion(chat, store)
    expect(first).toMatchObject({ state: "version", hasCopy: true, added: 2 + 1 + 3, removed: 1, files: 3, behind: 0 })
    expect((await inspectVersion(chat, store)).fingerprint).toBe(first.fingerprint)
    write(chat.worktreePath!, "style.css", "body { color: blue }\n")
    expect((await inspectVersion(chat, store)).fingerprint).not.toBe(first.fingerprint)
  })
})

describe("«Принять в сайт»", () => {
  it("merges the chat's work (saving its loose files first) into the main branch, locally, and puts the copy in step with it", async () => {
    const store = memoryVersionStore()
    const chat = copy("accept")
    write(chat.worktreePath!, "about.html", "About\n")
    commit(chat.worktreePath!, "about")
    write(chat.worktreePath!, "contacts.html", "Contacts\n")
    const result = await acceptVersion(chat, store)
    expect(result).toMatchObject({ ok: true })
    expect(readFileSync(join(main, "about.html"), "utf8")).toBe("About\n")
    expect(readFileSync(join(main, "contacts.html"), "utf8")).toBe("Contacts\n")
    expect(git(main, "status", "--porcelain")).toBe("")
    expect(git(main, "rev-parse", "--abbrev-ref", "HEAD")).toBe("trunk")
    expect(git(main, "log", "-1", "--format=%P").split(" ")).toHaveLength(2)
    expect(git(chat.worktreePath!, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "HEAD"))
    expect(await inspectVersion(chat, store)).toMatchObject({ state: "accepted", files: 0, behind: 0 })
    // A new change after the acceptance is a version again.
    write(chat.worktreePath!, "more.html", "More\n")
    expect((await inspectVersion(chat, store)).state).toBe("version")
  })

  it("makes the other chat's version show that it is behind the main site", async () => {
    const store = memoryVersionStore()
    const first = copy("first")
    const second = copy("second")
    write(first.worktreePath!, "book.html", "Reserve a loaf\n")
    write(second.worktreePath!, "hero.html", "Warm\n")
    expect((await inspectVersion(second, store)).behind).toBe(0)
    expect(await acceptVersion(first, store)).toMatchObject({ ok: true })
    const after = await inspectVersion(second, store)
    expect(after.state).toBe("version")
    expect(after.behind).toBeGreaterThan(0)
    // Accepting the second one is still a clean merge (different files).
    expect(await acceptVersion(second, store)).toMatchObject({ ok: true })
    expect(existsSync(join(main, "book.html")) && existsSync(join(main, "hero.html"))).toBe(true)
  })

  it("aborts a conflicting merge cleanly and names the files", async () => {
    const store = memoryVersionStore()
    const chat = copy("conflict")
    write(chat.worktreePath!, "style.css", "body { color: green }\n")
    commit(chat.worktreePath!, "green")
    write(main, "style.css", "body { color: black }\n")
    commit(main, "black")
    const head = git(main, "rev-parse", "HEAD")
    const result = await acceptVersion(chat, store)
    expect(result).toEqual({ ok: false, code: "conflict", conflicts: ["style.css"] })
    expect(git(main, "rev-parse", "HEAD")).toBe(head)
    expect(git(main, "status", "--porcelain")).toBe("")
    expect(existsSync(join(main, ".git", "MERGE_HEAD"))).toBe(false)
    expect(readFileSync(join(main, "style.css"), "utf8")).toBe("body { color: black }\n")
    expect((await inspectVersion(chat, store))).toMatchObject({ state: "version", behind: 1 })
  })

  it("does not touch a main folder with unsaved changes, and says there is nothing to take when there is nothing", async () => {
    const store = memoryVersionStore()
    const chat = copy("dirty")
    expect(await acceptVersion(chat, store)).toEqual({ ok: false, code: "nothing" })
    write(chat.worktreePath!, "x.html", "x\n")
    write(main, "index.html", "unsaved edit\n")
    expect(await acceptVersion(chat, store)).toEqual({ ok: false, code: "main-dirty" })
    expect(existsSync(join(main, "x.html"))).toBe(false)
    git(main, "checkout", "--", "index.html")
    expect(await acceptVersion({ ...chat, worktreePath: null }, store)).toEqual({ ok: false, code: "no-copy" })
  })
})

describe("files the preview's install step leaves behind", () => {
  it("are not counted, do not block an accept and are not committed", async () => {
    const store = memoryVersionStore()
    const chat = copy("lock")
    write(chat.worktreePath!, "index.html", "<h1>Menu</h1>\nHours\nLock page\n")
    write(chat.worktreePath!, "package-lock.json", "{}\n{}\n{}\n")
    write(main, "package-lock.json", "{}\n")
    expect(await inspectVersion(chat, store)).toMatchObject({ added: 1, removed: 0, files: 1 })
    const result = await acceptVersion(chat, store)
    expect(result.ok).toBe(true)
    expect(git(chat.worktreePath!, "ls-files", "package-lock.json")).toBe("")
    rmSync(join(main, "package-lock.json"))
  })
})

describe("«Отклонить»", () => {
  it("only marks this state of the changes: the files stay, and a new edit reopens the version", async () => {
    const store = memoryVersionStore()
    const chat = copy("reject")
    write(chat.worktreePath!, "idea.html", "idea\n")
    const rejected = await rejectVersion(chat, store)
    expect(rejected.state).toBe("rejected")
    expect(readFileSync(join(chat.worktreePath!, "idea.html"), "utf8")).toBe("idea\n")
    expect(git(chat.worktreePath!, "rev-parse", "--abbrev-ref", "HEAD")).toBe("reject")
    expect((await inspectVersion(chat, store)).state).toBe("rejected")
    write(chat.worktreePath!, "idea2.html", "again\n")
    expect((await inspectVersion(chat, store)).state).toBe("version")
    await rejectVersion(chat, store)
    expect((await reopenVersion(chat, store)).state).toBe("version")
  })
})

describe("«Принять в сайт» beside the owner's unsaved edits (aroundUnsaved)", () => {
  it("merges around an edited tracked file, a staged file and a new file, and leaves all three exactly as they were", async () => {
    const store = memoryVersionStore()
    write(main, "owner-a.txt", "a\n")
    write(main, "owner-b.txt", "b\n")
    commit(main, "owner files")
    const chat = copy("around")
    write(chat.worktreePath!, "feature.html", "Feature\n")
    commit(chat.worktreePath!, "feature")
    write(chat.worktreePath!, "loose.html", "Loose\n")
    write(main, "owner-a.txt", "a edited\n")
    write(main, "owner-b.txt", "b staged\n")
    git(main, "add", "owner-b.txt")
    write(main, "owner-new.txt", "brand new\n")
    const headBefore = git(main, "rev-parse", "HEAD")
    const result = await acceptVersion(chat, store, { aroundUnsaved: true, recentEditMs: 0 })
    expect(result).toMatchObject({ ok: true, withUnsavedEdits: true })
    expect(readFileSync(join(main, "feature.html"), "utf8")).toBe("Feature\n")
    expect(readFileSync(join(main, "loose.html"), "utf8")).toBe("Loose\n")
    expect(readFileSync(join(main, "owner-a.txt"), "utf8")).toBe("a edited\n")
    expect(readFileSync(join(main, "owner-b.txt"), "utf8")).toBe("b staged\n")
    expect(readFileSync(join(main, "owner-new.txt"), "utf8")).toBe("brand new\n")
    expect(git(main, "status", "--porcelain").split("\n").map((line) => line.trim()).sort()).toEqual(["?? owner-new.txt", "M  owner-b.txt", "M owner-a.txt"])
    expect(git(main, "diff", "--cached", "--name-only")).toBe("owner-b.txt")
    // A real merge commit on top of the old head, so «Отменить» can revert it
    const parents = git(main, "log", "-1", "--format=%P").split(" ")
    expect(parents).toHaveLength(2)
    expect(parents[0]).toBe(headBefore)
    expect(git(main, "rev-parse", "HEAD")).toBe((result as { commit: string }).commit)
    expect(git(chat.worktreePath!, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "HEAD"))
    expect(await inspectVersion(chat, store)).toMatchObject({ state: "accepted", files: 0 })
    git(main, "reset", "-q", "--hard", "HEAD")
    git(main, "clean", "-fdq")
  })

  it("waits while the owner's unsaved files were changed a moment ago, and goes in once they have been still", async () => {
    const store = memoryVersionStore()
    const chat = copy("hot")
    write(chat.worktreePath!, "hot.html", "Hot\n")
    commit(chat.worktreePath!, "hot")
    write(main, "owner-hot.txt", "typing right now\n")
    const headBefore = git(main, "rev-parse", "HEAD")
    // default window: the file is seconds old
    expect(await acceptVersion(chat, store, { aroundUnsaved: true })).toMatchObject({ ok: false, code: "main-dirty", message: RECENT_EDITS })
    expect(git(main, "rev-parse", "HEAD")).toBe(headBefore)
    // the same file, once it is older than the window
    const old = new Date(Date.now() - 10 * 60_000)
    utimesSync(join(main, "owner-hot.txt"), old, old)
    expect(await acceptVersion(chat, store, { aroundUnsaved: true })).toMatchObject({ ok: true, withUnsavedEdits: true })
    expect(readFileSync(join(main, "owner-hot.txt"), "utf8")).toBe("typing right now\n")
    git(main, "clean", "-fdq")
  })

  it("waits, naming the files, when the work changes a file the owner is editing; nothing moves", async () => {
    const store = memoryVersionStore()
    const chat = copy("overlap")
    write(chat.worktreePath!, "owner-a.txt", "a by agent\n")
    write(chat.worktreePath!, "other.html", "Other\n")
    commit(chat.worktreePath!, "agent")
    write(main, "owner-a.txt", "a mine\n")
    const head = git(main, "rev-parse", "HEAD")
    const result = await acceptVersion(chat, store, { aroundUnsaved: true, recentEditMs: 0 })
    expect(result).toEqual({ ok: false, code: "main-dirty", conflicts: ["owner-a.txt"] })
    expect(git(main, "rev-parse", "HEAD")).toBe(head)
    expect(readFileSync(join(main, "owner-a.txt"), "utf8")).toBe("a mine\n")
    expect(existsSync(join(main, "other.html"))).toBe(false)
    // Without the option the old behaviour stays
    expect(await acceptVersion(chat, store)).toEqual({ ok: false, code: "main-dirty" })
    git(main, "checkout", "--", "owner-a.txt")
  })

  it("refuses to overwrite an untracked file of the owner with the same name", async () => {
    const store = memoryVersionStore()
    const chat = copy("untracked-clash")
    write(chat.worktreePath!, "notes.md", "agent notes\n")
    commit(chat.worktreePath!, "notes")
    write(main, "notes.md", "owner notes\n")
    const result = await acceptVersion(chat, store, { aroundUnsaved: true, recentEditMs: 0 })
    expect(result).toMatchObject({ ok: false, code: "main-dirty" })
    expect(readFileSync(join(main, "notes.md"), "utf8")).toBe("owner notes\n")
    rmSync(join(main, "notes.md"))
  })

  it("reports a real conflict as a conflict even while the main folder has unsaved edits", async () => {
    const store = memoryVersionStore()
    const chat = copy("dirty-conflict")
    write(chat.worktreePath!, "style.css", "body { color: green }\n")
    commit(chat.worktreePath!, "green")
    write(main, "style.css", "body { color: navy }\n")
    commit(main, "navy")
    write(main, "owner-b.txt", "dirty again\n")
    const head = git(main, "rev-parse", "HEAD")
    const result = await acceptVersion(chat, store, { aroundUnsaved: true, recentEditMs: 0 })
    expect(result).toEqual({ ok: false, code: "conflict", conflicts: ["style.css"] })
    expect(git(main, "rev-parse", "HEAD")).toBe(head)
    expect(readFileSync(join(main, "owner-b.txt"), "utf8")).toBe("dirty again\n")
    git(main, "checkout", "--", "owner-b.txt")
  })

  it("lists both sides of a rename among the unsaved paths", async () => {
    git(main, "mv", "owner-a.txt", "owner-renamed.txt")
    write(main, "spaced name.txt", "x\n")
    expect((await dirtyPaths(main)).sort()).toEqual(["owner-a.txt", "owner-renamed.txt", "spaced name.txt"])
    git(main, "mv", "owner-renamed.txt", "owner-a.txt")
    rmSync(join(main, "spaced name.txt"))
  })
})
