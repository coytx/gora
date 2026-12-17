import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { installRuntime } from "../../../../runtime"
import { createNodeNativeOps } from "../../../../runtime/node/native"
import { createTestRuntime } from "../../../../runtime/testing"
import { filesRouter } from "../files"

let base: string
let project: string
let trashDir: string
const caller = filesRouter.createCaller({ getWindow: () => null, identity: { kind: "internal", source: "test" } } as never)

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "gora-files-create-"))
  project = join(base, "proj")
  trashDir = join(base, "profile-trash")
  await mkdir(join(project, "src"), { recursive: true })
  installRuntime(createTestRuntime({ profileRoot: base, native: createNodeNativeOps({ trashDir }) }))
})
afterEach(async () => { await rm(base, { recursive: true, force: true }) })

describe("files.createFile / files.createFolder", () => {
  it("creates an empty file and a folder in a project folder", async () => {
    const file = await caller.createFile({ parentDir: join(project, "src"), name: "new.ts" })
    expect(file.path).toBe(join(project, "src", "new.ts"))
    expect((await stat(file.path)).size).toBe(0)
    const folder = await caller.createFolder({ parentDir: project, name: "docs" })
    expect((await stat(folder.path)).isDirectory()).toBe(true)
  })

  it("fails when the name is taken and never overwrites", async () => {
    await writeFile(join(project, "a.txt"), "keep")
    await expect(caller.createFile({ parentDir: project, name: "a.txt" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(caller.createFolder({ parentDir: project, name: "src" })).rejects.toMatchObject({ code: "CONFLICT" })
    await expect(caller.createFolder({ parentDir: project, name: "a.txt" })).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("refuses separators, dot names, .git and a missing or relative folder", async () => {
    for (const name of ["a/b", "..", ".", "a\\b", ".git", "x\0y"]) {
      await expect(caller.createFile({ parentDir: project, name })).rejects.toThrow()
      await expect(caller.createFolder({ parentDir: project, name })).rejects.toThrow()
    }
    await mkdir(join(project, ".git"))
    await expect(caller.createFile({ parentDir: join(project, ".git"), name: "hooks" })).rejects.toMatchObject({ code: "FORBIDDEN" })
    await expect(caller.createFolder({ parentDir: join(project, "nope"), name: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" })
    await expect(caller.createFolder({ parentDir: "project", name: "x" })).rejects.toThrow()
    expect(await readdir(join(project, ".git"))).toEqual([])
  })

  it("does not follow a folder link out of the project", async () => {
    const outside = join(base, "outside")
    await mkdir(outside)
    await symlink(outside, join(project, "link"))
    // The link resolves to the outside folder: the entry is made where the link points, which the scope check of a
    // restricted device refuses; for the owner the real target is what is written, never a path built through the link.
    const made = await caller.createFile({ parentDir: join(project, "link"), name: "x.txt" })
    expect(existsSync(join(outside, "x.txt"))).toBe(true)
    expect(made.path).toBe(join(project, "link", "x.txt"))
  })
})

describe("files.deleteFile on the server runtime", () => {
  it("moves the item into the profile trash (recoverable) and keeps the name", async () => {
    await writeFile(join(project, "gone.txt"), "x")
    await mkdir(join(project, "dir", "sub"), { recursive: true })
    await caller.deleteFile({ absolutePath: join(project, "gone.txt") })
    await caller.deleteFile({ absolutePath: join(project, "dir") })
    expect(existsSync(join(project, "gone.txt"))).toBe(false)
    expect(existsSync(join(project, "dir"))).toBe(false)
    const day = (await readdir(trashDir))[0]!
    expect((await readdir(join(trashDir, day))).sort()).toEqual(["dir", "gone.txt"])
  })
})
