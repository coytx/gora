import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/** While `wait` is set, listing a folder named "slow" hangs: a full pass caught in the middle of its walk. */
const gate = vi.hoisted(() => ({ wait: null as Promise<void> | null, entered: () => {} }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>()
  return { ...original, readdir: async (path: any, options: any) => {
    if (gate.wait && String(path).endsWith("slow")) { gate.entered(); await gate.wait }
    return (original.readdir as any)(path, options)
  } }
})
import { createSharedFileIndex, type SharedFileChange } from "../shared-files"

let base: string
beforeEach(async () => { base = await mkdtemp(join(tmpdir(), "gora-index-refresh-")); await mkdir(join(base, "workspaces", "a"), { recursive: true }); await mkdir(join(base, "workspaces", "b"), { recursive: true }) })
afterEach(async () => { await rm(base, { recursive: true, force: true }) })

describe("scoped refresh", () => {
  it("observes only the changed paths and keeps identities across a move between scopes", async () => {
    const changes: SharedFileChange[][] = []
    const root = { id: "workspaces", path: join(base, "workspaces"), writable: true }
    await writeFile(join(root.path, "a", "one.txt"), "1")
    await writeFile(join(root.path, "b", "two.txt"), "2")
    const index = createSharedFileIndex({ roots: [root], onChange: (list) => { changes.push(list) } })
    const [one, two] = (await index.reconcile()).sort((x, y) => x.relativePath.localeCompare(y.relativePath))
    changes.length = 0

    // An unscoped change is not seen by a scoped refresh.
    await writeFile(join(root.path, "b", "new.txt"), "n")
    await rename(join(root.path, "a", "one.txt"), join(root.path, "a", "uno.txt"))
    await index.refresh([{ rootId: "workspaces", relativePath: "a" }])
    expect(changes.flat().map((c) => [c.kind, c.after.relativePath, c.after.id])).toEqual([["renamed", "a/uno.txt", one!.id]])
    expect(index.snapshot().some((r) => r.relativePath === "b/new.txt")).toBe(false)

    // A move out of a scope into another: both paths given, still a rename.
    changes.length = 0
    await rename(join(root.path, "b", "two.txt"), join(root.path, "a", "two.txt"))
    await index.refresh([{ rootId: "workspaces", relativePath: "b/two.txt" }, { rootId: "workspaces", relativePath: "a/two.txt" }, { rootId: "workspaces", relativePath: "a/two.txt/" }])
    expect(changes.flat().map((c) => [c.kind, c.after.relativePath, c.after.id])).toEqual([["renamed", "a/two.txt", two!.id]])

    // A deleted folder: records under it go missing, others stay.
    changes.length = 0
    await rm(join(root.path, "a"), { recursive: true })
    await index.refresh([{ rootId: "workspaces", relativePath: "a" }, { rootId: "unknown", relativePath: "x" }])
    expect(changes.flat().map((c) => c.kind).sort()).toEqual(["missing", "missing"])
    expect(index.snapshot().filter((r) => r.state === "present")).toEqual([])
    // A whole-root scope sees the unscoped file.
    await index.refresh([{ rootId: "workspaces", relativePath: "" }])
    expect(index.snapshot().find((r) => r.relativePath === "b/new.txt")).toMatchObject({ state: "present" })
  })

  it("answers reads and saves while a full pass walks, and the pass does not undo the save", async () => {
    const root = { id: "workspaces", path: join(base, "workspaces"), writable: true }
    await mkdir(join(root.path, "slow"))
    await writeFile(join(root.path, "a.txt"), "old")
    const index = createSharedFileIndex({ roots: [root] })
    const [file] = await index.reconcile()
    let release!: () => void
    const entered = new Promise<void>((done) => { gate.entered = done })
    gate.wait = new Promise<void>((done) => { release = done })
    const pass = index.reconcile()
    await entered
    const read = await index.readVersion(file!.id)
    const saved = await index.writeIfVersion(file!.id, read.version, Buffer.from("saved"))
    gate.wait = null
    release()
    expect(await pass).toEqual([saved])
  })

  it("forgets the oldest vanished files beyond the cap", async () => {
    const root = { id: "workspaces", path: join(base, "workspaces"), writable: true }
    await writeFile(join(root.path, "one"), "1")
    await writeFile(join(root.path, "two"), "2")
    const index = createSharedFileIndex({ roots: [root], maxMissingRecords: 1 })
    await index.reconcile()
    await rm(join(root.path, "one"))
    await index.reconcile()
    await rm(join(root.path, "two"))
    expect((await index.reconcile()).map((r) => r.relativePath)).toEqual(["two"])
  })
})
