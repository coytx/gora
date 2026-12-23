/**
 * The shared-files index stays bounded: path ignores, per-directory / per-depth / per-pass limits that keep existing
 * records unchanged, no copies of the index per lookup, and unchanged records reused as they are (real temp trees).
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPathIgnore, createSharedFileIndex, isIgnoredIndexDirectory, isIgnoredIndexPath } from "../shared-files"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const operation of cleanup.splice(0).reverse()) await operation() })
async function tree(files: Record<string, string>) {
  const base = await mkdtemp(join(tmpdir(), "gora-shared-bounds-"))
  cleanup.push(() => rm(base, { recursive: true, force: true }))
  const path = join(base, "workspaces")
  await mkdir(path, { recursive: true })
  for (const [name, text] of Object.entries(files)) { await mkdir(join(path, name, ".."), { recursive: true }); await writeFile(join(path, name), text) }
  return { root: { id: "workspaces", path, writable: true }, base }
}
const paths = (records: Array<{ relativePath: string; state: string }>) => records.filter((r) => r.state === "present").map((r) => r.relativePath).sort()

describe("path ignore rules", () => {
  const ignore = createPathIgnore(["workspaces/browser/chromium-src", "**/.claude/worktrees"])
  it("matches an exact directory and a suffix pattern, not look-alikes", () => {
    expect(ignore.directory("workspaces", "browser/chromium-src")).toBe(true)
    expect(ignore.directory("library", "browser/chromium-src")).toBe(false)
    expect(ignore.directory("workspaces", "browser/chromium-src-notes")).toBe(false)
    expect(ignore.directory("workspaces", "gora/.claude/worktrees")).toBe(true)
    expect(ignore.directory("workspaces", ".claude/worktrees")).toBe(true)
    expect(ignore.directory("workspaces", "gora/.claude/worktrees-old")).toBe(false)
  })
  it("tells whether a stored file path lies below an ignored directory (names or paths)", () => {
    const names = new Set(["node_modules", ".pytest_cache"])
    expect(isIgnoredIndexPath("workspaces", "browser/chromium-src/base/a.cc", names, ignore)).toBe(true)
    expect(isIgnoredIndexPath("workspaces", "gora/.claude/worktrees/w1/src/a.ts", names, ignore)).toBe(true)
    expect(isIgnoredIndexPath("workspaces", "app/node_modules/x/index.js", names, ignore)).toBe(true)
    expect(isIgnoredIndexPath("workspaces", "app/src/index.js", names, ignore)).toBe(false)
    // a file that merely has an ignored name is a document
    expect(isIgnoredIndexPath("workspaces", "app/node_modules", names, ignore)).toBe(false)
    expect(isIgnoredIndexDirectory("workspaces", "app/node_modules", names, ignore)).toBe(true)
  })
})

describe("scan bounds", () => {
  it("leaves ignored path prefixes out of the index", async () => {
    const { root } = await tree({ "keep/a.txt": "a", "browser/chromium-src/base/x.cc": "x", "proj/.claude/worktrees/w1/y.ts": "y", "proj/real.ts": "r" })
    const index = createSharedFileIndex({ roots: [root], ignoredPaths: ["workspaces/browser/chromium-src", "**/.claude/worktrees"] })
    expect(paths(await index.reconcile())).toEqual(["keep/a.txt", "proj/real.ts"])
    // a scoped refresh of an ignored path adds nothing either
    await index.refresh([{ rootId: "workspaces", relativePath: "browser/chromium-src/base" }])
    expect(paths(index.snapshot())).toEqual(["keep/a.txt", "proj/real.ts"])
  })

  it("does not list a directory over the entry limit and keeps the records it already had", async () => {
    const files: Record<string, string> = { "small/a.txt": "a" }
    for (let i = 0; i < 30; i++) files[`crowded/f${i}.txt`] = String(i)
    const { root } = await tree(files)
    const before = await createSharedFileIndex({ roots: [root] }).reconcile()
    expect(before).toHaveLength(31)
    const onLimit = vi.fn()
    const limited = createSharedFileIndex({ roots: [root], initialRecords: before, maxDirectoryEntries: 10, onLimit })
    const after = await limited.reconcile()
    expect(after.filter((r) => r.state === "present")).toHaveLength(31)
    expect(after.filter((r) => r.state === "missing")).toHaveLength(0)
    expect(onLimit).toHaveBeenCalledWith(expect.objectContaining({ kind: "directory-entries", path: expect.stringContaining("crowded") }))
    // and a fresh index simply does not add them
    const fresh = createSharedFileIndex({ roots: [root], maxDirectoryEntries: 10 })
    expect(paths(await fresh.reconcile())).toEqual(["small/a.txt"])
  })

  it("stops entering directories past the depth limit", async () => {
    const { root } = await tree({ "a/b/c/d/deep.txt": "d", "a/top.txt": "t" })
    const onLimit = vi.fn()
    const index = createSharedFileIndex({ roots: [root], maxDepth: 2, onLimit })
    expect(paths(await index.reconcile())).toEqual(["a/top.txt"])
    expect(onLimit).toHaveBeenCalledWith(expect.objectContaining({ kind: "depth" }))
  })

  it("a pass observes at most maxScannedFiles; what it did not reach keeps its record and nothing turns missing", async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 12; i++) files[`d${i % 3}/f${i}.txt`] = String(i)
    const { root } = await tree(files)
    const before = await createSharedFileIndex({ roots: [root] }).reconcile()
    expect(before).toHaveLength(12)
    const onLimit = vi.fn()
    const index = createSharedFileIndex({ roots: [root], initialRecords: before, maxScannedFiles: 5, onLimit })
    const after = await index.reconcile()
    expect(after.filter((r) => r.state === "missing")).toHaveLength(0)
    expect(after.map((r) => r.id).sort()).toEqual(before.map((r) => r.id).sort())
    expect(onLimit).toHaveBeenCalledWith(expect.objectContaining({ kind: "scanned-files" }))
    const fresh = createSharedFileIndex({ roots: [root], maxScannedFiles: 5 })
    expect((await fresh.reconcile()).length).toBeLessThanOrEqual(5)
  })
})

describe("no copies of the index", () => {
  it("an unchanged pass changes nothing and keeps every id", async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 300; i++) files[`dir${i % 10}/file-${i}.txt`] = `text ${i}`
    const { root } = await tree(files)
    const first = await createSharedFileIndex({ roots: [root] }).reconcile()
    const owned = first.map((r) => ({ ...r }))
    const onChange = vi.fn()
    const index = createSharedFileIndex({ roots: [root], initialRecords: owned, ownInitialRecords: true, onChange })
    expect(await index.reconcile()).toEqual(first)
    expect(await index.reconcile()).toEqual(first)
    expect(onChange).not.toHaveBeenCalled()
    // handed over, not copied: the caller's array is the index's own
    expect(index.get(first[0].id)).toEqual(first[0])
  })

  it("get, getByPath, size and page do not copy the index (they copy the records they return)", async () => {
    const { root } = await tree({ "a.txt": "a", "b/c.txt": "c", "b/d.txt": "d" })
    const index = createSharedFileIndex({ roots: [root] })
    const records = await index.reconcile()
    const c = records.find((r) => r.relativePath === "b/c.txt")!
    expect(index.size()).toBe(3)
    expect(index.get(c.id)).toEqual(c)
    expect(index.get(c.id)).not.toBe(index.get(c.id))
    expect(index.get("missing-id")).toBeUndefined()
    expect(index.getByPath("workspaces", "b/c.txt")).toEqual(c)
    expect(index.getByPath("workspaces", "nope")).toBeUndefined()
    const page = index.page({ limit: 1, offset: 1, accept: (r) => r.relativePath.startsWith("b/") })
    expect(page).toMatchObject({ total: 2, truncated: false })
    expect(page.records).toHaveLength(1)
    expect(index.page({ limit: 2 })).toMatchObject({ total: 3, truncated: true })
  })

  it("readVersion refreshes one record in place and a failing save is undone", async () => {
    const { root } = await tree({ "a.txt": "one", "b.txt": "two" })
    let fail = false
    const index = createSharedFileIndex({ roots: [root], onChange: () => { if (fail) throw new Error("save failed") } })
    const [a] = (await index.reconcile()).filter((r) => r.relativePath === "a.txt")
    await writeFile(join(root.path, "a.txt"), "changed text")
    fail = true
    await expect(index.readVersion(a.id)).rejects.toThrow("save failed")
    expect(index.get(a.id)!.version).toBe(a.version)
    fail = false
    const read = await index.readVersion(a.id)
    expect(read.data.toString()).toBe("changed text")
    expect(index.get(a.id)!.version).toBe(read.version)
    expect(index.size()).toBe(2)
  })
})

describe("memory pressure", () => {
  it("postpones a periodic pass while the host says memory is tight, but never the first one", async () => {
    const { root } = await tree({ "a.txt": "a" })
    const index = createSharedFileIndex({ roots: [root] })
    let tight = false
    const stop = index.startWatching({ intervalMs: 30, maxIntervalMs: 30, debounceMs: 10, onError: vi.fn(), shouldDefer: () => tight, deferMs: 500 })
    try {
      await vi.waitFor(() => expect(index.size()).toBe(1), { timeout: 3000, interval: 10 })
      // let the first pass settle, then change the tree while memory is tight
      await new Promise((resolve) => setTimeout(resolve, 100))
      tight = true
      await writeFile(join(root.path, "b.txt"), "b")
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(index.size()).toBe(1) // postponed
      tight = false
      await vi.waitFor(() => expect(index.size()).toBe(2), { timeout: 3000, interval: 20 })
    } finally { stop() }
  })
})
