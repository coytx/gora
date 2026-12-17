import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { PROJECT_UPLOAD_MAX_BYTES, discardProjectUpload, writeProjectUploadChunk, type ProjectUploadChunk } from "../project-upload"

let base: string
let project: string
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "upload-"))
  project = join(base, "proj")
  mkdirSync(join(project, "docs"), { recursive: true })
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

function chunk(over: Partial<ProjectUploadChunk> & { text?: string }): ProjectUploadChunk {
  const data = Buffer.from(over.text ?? "hello")
  return { projectPath: project, dir: "", name: "a.txt", uploadId: "upload-0001", offset: 0, size: data.length, data, ...over }
}

describe("writeProjectUploadChunk", () => {
  it("writes a file sent in chunks into a folder of the project", async () => {
    const first = await writeProjectUploadChunk(chunk({ dir: "docs", text: "hel", size: 5 }))
    expect(first).toMatchObject({ received: 3, done: false })
    expect(readdirSync(join(project, "docs"))).toEqual([".upload-0001.gora-upload"])
    const last = await writeProjectUploadChunk(chunk({ dir: "docs", text: "lo", offset: 3, size: 5 }))
    expect(last).toMatchObject({ received: 5, done: true, name: "a.txt", path: "docs/a.txt" })
    expect(readFileSync(join(project, "docs", "a.txt"), "utf-8")).toBe("hello")
    expect(readdirSync(join(project, "docs"))).toEqual(["a.txt"])
  })

  it("writes an empty file and numbers a clash instead of overwriting", async () => {
    writeFileSync(join(project, "a.txt"), "old")
    const empty = await writeProjectUploadChunk(chunk({ text: "", name: "empty.txt" }))
    expect(empty).toMatchObject({ done: true, name: "empty.txt" })
    const clash = await writeProjectUploadChunk(chunk({ text: "new", uploadId: "upload-0002" }))
    expect(clash.name).toBe("a (2).txt")
    expect(readFileSync(join(project, "a.txt"), "utf-8")).toBe("old")
  })

  it("replaces or skips on request", async () => {
    writeFileSync(join(project, "a.txt"), "old")
    await writeProjectUploadChunk(chunk({ text: "new", onConflict: "replace" }))
    expect(readFileSync(join(project, "a.txt"), "utf-8")).toBe("new")
    const skipped = await writeProjectUploadChunk(chunk({ text: "zzz", uploadId: "upload-0002", onConflict: "skip" }))
    expect(skipped.skipped).toBe(true)
    expect(readFileSync(join(project, "a.txt"), "utf-8")).toBe("new")
    expect(readdirSync(project).filter((n) => n.endsWith(".gora-upload"))).toEqual([])
  })

  it("creates the folders of a dropped directory", async () => {
    const done = await writeProjectUploadChunk(chunk({ dir: "docs", relativeDir: "set/inner", text: "x" }))
    expect(done.path).toBe("docs/set/inner/a.txt")
    expect(existsSync(join(project, "docs", "set", "inner", "a.txt"))).toBe(true)
  })

  it("refuses paths that leave the project", async () => {
    for (const over of [{ dir: ".." }, { dir: "docs/../../x" }, { dir: "/etc" }, { relativeDir: "../x" }, { dir: ".git" }, { name: "../x.txt" }, { name: "a/b.txt" }, { name: ".." }, { dir: "a\0b" }]) {
      await expect(writeProjectUploadChunk(chunk(over)), JSON.stringify(over)).rejects.toMatchObject({ code: "BAD_REQUEST" })
    }
    expect(existsSync(join(base, "x.txt"))).toBe(false)
  })

  it("refuses a folder that is a link out of the project", async () => {
    const outside = join(base, "outside")
    mkdirSync(outside)
    symlinkSync(outside, join(project, "escape"))
    await expect(writeProjectUploadChunk(chunk({ dir: "escape" }))).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(writeProjectUploadChunk(chunk({ dir: "docs" }))).resolves.toBeTruthy()
    expect(readdirSync(outside)).toEqual([])
  })

  it("refuses a missing project or folder", async () => {
    await expect(writeProjectUploadChunk(chunk({ projectPath: join(base, "nope") }))).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await expect(writeProjectUploadChunk(chunk({ dir: "missing" }))).rejects.toMatchObject({ code: "BAD_REQUEST" })
  })

  it("keeps to the size limit and to the order of the chunks", async () => {
    await expect(writeProjectUploadChunk(chunk({ size: PROJECT_UPLOAD_MAX_BYTES + 1 }))).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" })
    await expect(writeProjectUploadChunk(chunk({ text: "abc", size: 2 }))).rejects.toMatchObject({ code: "BAD_REQUEST" })
    await writeProjectUploadChunk(chunk({ text: "ab", size: 5 }))
    await expect(writeProjectUploadChunk(chunk({ text: "cd", offset: 3, size: 5 }))).rejects.toMatchObject({ code: "CONFLICT" })
  })

  it("discards a partial upload", async () => {
    await writeProjectUploadChunk(chunk({ text: "ab", size: 5 }))
    await discardProjectUpload({ projectPath: project, dir: "", uploadId: "upload-0001" })
    expect(readdirSync(project).filter((n) => n.endsWith(".gora-upload"))).toEqual([])
  })
})
