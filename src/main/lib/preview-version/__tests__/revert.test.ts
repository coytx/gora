import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { acceptVersion, memoryVersionStore, revertApplied, type VersionTarget } from "../git"

/** «Отменить»: what one addition brought into the main site goes back out; later work stays. */
describe("revertApplied", () => {
  let root = ""
  let main = ""
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim()
  const write = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text)
  const read = (file: string) => readFileSync(join(main, file), "utf8")
  const copy = (name: string): VersionTarget => {
    const path = join(root, `wt-${name}`)
    git(main, "worktree", "add", "-q", "-b", name, path)
    return { chatId: name, projectPath: main, worktreePath: path }
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "gora-revert-"))
    main = join(root, "main")
    execFileSync("git", ["init", "-q", "-b", "trunk", main])
    write(main, "index.html", "<h1>Menu</h1>\n")
    write(main, "about.html", "About\n")
    git(main, "add", ".")
    git(main, "commit", "-q", "-m", "base")
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it("takes back exactly one addition and keeps what came after it", async () => {
    const store = memoryVersionStore()
    const hero = copy("hero")
    write(hero.worktreePath!, "index.html", "<h1>Menu</h1>\n<section>Hero</section>\n")
    const first = await acceptVersion(hero, store)
    expect(first.ok).toBe(true)
    const footer = copy("footer")
    write(footer.worktreePath!, "about.html", "About\nFooter\n")
    const second = await acceptVersion(footer, store)
    expect(second.ok).toBe(true)

    const undo = await revertApplied(main, (first as { commit: string }).commit, "Gora: отменено «hero»")
    expect(undo).toEqual({ ok: true })
    expect(read("index.html")).toBe("<h1>Menu</h1>\n")
    expect(read("about.html")).toBe("About\nFooter\n")
    expect(git(main, "log", "-1", "--format=%s")).toBe("Gora: отменено «hero»")
    expect(git(main, "status", "--porcelain")).toBe("")
  })

  it("takes an addition back beside unsaved edits in other files and leaves them exactly as they were", async () => {
    const store = memoryVersionStore()
    const notes = copy("notes")
    write(notes.worktreePath!, "notes.txt", "n\n")
    const added = await acceptVersion(notes, store)
    write(main, "about.html", "About\nFooter\nlocal edit\n")
    expect(await revertApplied(main, (added as { commit: string }).commit, "undo")).toEqual({ ok: true })
    expect(read("about.html")).toBe("About\nFooter\nlocal edit\n")
    expect(existsSync(join(main, "notes.txt"))).toBe(false)
    expect(git(main, "log", "-1", "--format=%s")).toBe("undo")
    expect(git(main, "status", "--porcelain")).toBe("M about.html")
    git(main, "checkout", "--", "about.html")
  })

  it("refuses an undo whose files overlap the unsaved edits, names them and changes nothing", async () => {
    const store = memoryVersionStore()
    const tweak = copy("tweak")
    write(tweak.worktreePath!, "about.html", "About\nFooter\ntweak\n")
    const added = await acceptVersion(tweak, store)
    expect(added.ok).toBe(true)
    const head = git(main, "rev-parse", "HEAD")
    write(main, "about.html", "About\nFooter\ntweak\nowner types here\n")
    expect(await revertApplied(main, (added as { commit: string }).commit, "undo")).toEqual({ ok: false, code: "main-dirty", conflicts: ["about.html"] })
    expect(read("about.html")).toBe("About\nFooter\ntweak\nowner types here\n")
    expect(git(main, "rev-parse", "HEAD")).toBe(head)
    git(main, "checkout", "--", "about.html")
  })

  it("an overlap with later work is aborted: the main folder stays as it was", async () => {
    const store = memoryVersionStore()
    const title = copy("title")
    write(title.worktreePath!, "index.html", "<h1>Shop</h1>\n")
    const added = await acceptVersion(title, store)
    write(main, "index.html", "<h1>Shop!</h1>\n")
    git(main, "commit", "-q", "-am", "later edit of the same line")
    const head = git(main, "rev-parse", "HEAD")
    const undo = await revertApplied(main, (added as { commit: string }).commit, "undo")
    expect(undo).toMatchObject({ ok: false, code: "conflict", conflicts: ["index.html"] })
    expect(git(main, "rev-parse", "HEAD")).toBe(head)
    expect(git(main, "status", "--porcelain")).toBe("")
  })

  it("work that was taken back goes in again together with what came after it, not only the new part", async () => {
    const store = memoryVersionStore()
    const page = copy("again")
    write(page.worktreePath!, "again.html", "work\n")
    const added = await acceptVersion(page, store)
    const commit = (added as { commit: string }).commit
    expect(await revertApplied(main, commit, "undo")).toEqual({ ok: true })
    write(page.worktreePath!, "fix.html", "fix\n")
    expect(await acceptVersion(page, store, { takenBack: commit })).toMatchObject({ ok: true })
    expect(read("again.html")).toBe("work\n")
    expect(read("fix.html")).toBe("fix\n")
    expect(git(main, "status", "--porcelain")).toBe("")
    expect(git(page.worktreePath!, "rev-parse", "HEAD")).toBe(git(main, "rev-parse", "HEAD"))
  })

  it("an unknown commit is a failure, not a crash", async () => {
    expect(await revertApplied(main, "f".repeat(40), "undo")).toMatchObject({ ok: false, code: "failed" })
  })
})
