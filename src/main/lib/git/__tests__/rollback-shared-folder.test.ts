import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

// A folder outside Gora's worktrees root is refused before the database is asked
vi.mock("../../db", () => ({ chats: {}, projects: {}, getDatabase: () => { throw new Error("not asked") } }))

import { applyRollbackStash, createRollbackStash } from "../stash"

describe("rollback in a folder that is not the chat's own copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "gora-rollback-"))
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it("touches no file, and lets the conversation be rolled back", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args])
    git("init", "-q")
    writeFileSync(join(dir, "a.txt"), "old")
    git("add", "-A")
    git("commit", "-qm", "first")
    await createRollbackStash(dir, "m1")
    // the owner or another chat works on after the checkpoint
    writeFileSync(join(dir, "a.txt"), "newer")
    writeFileSync(join(dir, "b.txt"), "untracked")
    expect(await applyRollbackStash(dir, "m1")).toEqual({ success: true, checkpointFound: true, filesKept: true })
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("newer")
    expect(existsSync(join(dir, "b.txt"))).toBe(true)
  })
})
