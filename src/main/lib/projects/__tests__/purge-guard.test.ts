/**
 * The path rule of «Удалить навсегда» (purge-guard.ts): below an allowed root only, never the root, no symlink
 * out, never a protected folder or one that holds it. Plain node, a temporary tree.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { judgePurgePath, type PurgeGuardConfig } from "../purge-guard"

describe("purge path guard", () => {
  let base: string
  let ws: string
  let outside: string
  let config: PurgeGuardConfig

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "gora-purge-guard-")))
    ws = join(base, "workspaces")
    outside = join(base, "elsewhere")
    mkdirSync(join(ws, "app"), { recursive: true })
    mkdirSync(join(ws, "gora", "sub"), { recursive: true })
    mkdirSync(join(ws, "group", "inner"), { recursive: true })
    mkdirSync(join(outside, "victim"), { recursive: true })
    writeFileSync(join(ws, "file.txt"), "x")
    symlinkSync(join(outside, "victim"), join(ws, "link"))
    symlinkSync(outside, join(ws, "escape"))
    config = { allowedRoots: [ws], protectedPaths: [join(ws, "gora"), join(ws, "group", "inner")] }
  })
  afterAll(() => rmSync(base, { recursive: true, force: true }))

  it("allows a real folder below the root", async () => {
    const verdict = await judgePurgePath(join(ws, "app"), config)
    expect(verdict).toMatchObject({ state: "ok", real: join(ws, "app") })
  })

  it("reports a folder that is already gone as missing (a repeated job finds nothing)", async () => {
    expect(await judgePurgePath(join(ws, "gone"), config)).toEqual({ state: "missing", path: join(ws, "gone") })
  })

  it("refuses the root itself, a relative path and a path outside every root", async () => {
    expect(await judgePurgePath(ws, config)).toMatchObject({ state: "refused", reason: "root" })
    expect(await judgePurgePath("app", config)).toMatchObject({ state: "refused", reason: "relative" })
    expect(await judgePurgePath(outside, config)).toMatchObject({ state: "refused", reason: "outside" })
    expect(await judgePurgePath("/", config)).toMatchObject({ state: "refused", reason: "outside" })
    expect(await judgePurgePath(join(base), config)).toMatchObject({ state: "refused", reason: "outside" })
  })

  it("refuses path traversal out of the root", async () => {
    expect(await judgePurgePath(join(ws, "app", "..", "..", "elsewhere", "victim"), config)).toMatchObject({ state: "refused", reason: "outside" })
    expect(await judgePurgePath(`${ws}/app/../../elsewhere`, config)).toMatchObject({ state: "refused", reason: "outside" })
    // A traversal that stays inside is fine and judged on the resolved path
    expect(await judgePurgePath(`${ws}/group/../app`, config)).toMatchObject({ state: "ok", real: join(ws, "app") })
  })

  it("refuses a symlink, and a folder reached through a symlink out of the root", async () => {
    expect(await judgePurgePath(join(ws, "link"), config)).toMatchObject({ state: "refused", reason: "symlink" })
    expect(await judgePurgePath(join(ws, "escape", "victim"), config)).toMatchObject({ state: "refused", reason: "symlink" })
    expect(existsSync(join(outside, "victim"))).toBe(true)
  })

  it("refuses a file and a missing path behind a symlink", async () => {
    expect(await judgePurgePath(join(ws, "file.txt"), config)).toMatchObject({ state: "refused", reason: "not_directory" })
    expect(await judgePurgePath(join(ws, "escape", "not-yet"), config)).toMatchObject({ state: "refused", reason: "symlink" })
  })

  it("never removes the protected folder (the Gora repo), what lies in it, or a folder that holds one", async () => {
    expect(await judgePurgePath(join(ws, "gora"), config)).toMatchObject({ state: "refused", reason: "protected" })
    expect(await judgePurgePath(join(ws, "gora", "sub"), config)).toMatchObject({ state: "refused", reason: "protected" })
    expect(await judgePurgePath(join(ws, "group"), config)).toMatchObject({ state: "refused", reason: "holds_protected" })
  })

  it("refuses a NUL byte and an empty path", async () => {
    expect(await judgePurgePath(`${ws}/app\0x`, config)).toMatchObject({ state: "refused" })
    expect(await judgePurgePath("", config)).toMatchObject({ state: "refused", reason: "relative" })
  })
})
