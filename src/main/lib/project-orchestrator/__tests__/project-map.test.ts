import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildProjectMap, resetProjectMapCache } from "../project-map"

let root = ""
const put = (path: string, bytes: number): void => {
  mkdirSync(join(root, path, ".."), { recursive: true })
  writeFileSync(join(root, path), Buffer.alloc(bytes, 97))
}
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "project-map-")); resetProjectMapCache() })
afterEach(() => { vi.useRealTimers(); rmSync(root, { recursive: true, force: true }) })

describe("project map", () => {
  it("counts files and tokens per folder, and opens a big one a level deeper", async () => {
    put("src/a.ts", 4_000); put("src/deep/b.ts", 4_000)
    put("big/one/x.txt", 1_000_000); put("big/two/y.txt", 400_000); put("big/top.txt", 4_000)
    put("big/huge.bin", 2_500_000)
    put("node_modules/m/i.js", 10); put(".cache/z", 10); put("src/.hidden", 10); put("readme.md", 10)
    mkdirSync(join(root, "empty")); symlinkSync(join(root, "src"), join(root, "link"))
    expect(await buildProjectMap(root)).toBe([
      "- big/ — 3 files, ~351k tokens", "  - big/one/ — 1 files, ~250k tokens", "  - big/two/ — 1 files, ~100k tokens",
      "- link/ — 2 files, ~2k tokens", "- src/ — 2 files, ~2k tokens",
    ].join("\n"))
  })
  it("hands out an old map at once and renews it behind", async () => {
    put("src/a.ts", 4_000)
    const first = await buildProjectMap(root)
    put("src/b.ts", 4_000)
    expect(await buildProjectMap(root)).toBe(first)
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] })
    expect(await buildProjectMap(root)).toBe(first)
    await vi.waitFor(async () => expect(await buildProjectMap(root)).toBe("- src/ — 2 files, ~2k tokens"))
  })
  it("does not hold the first turn longer than it may, and has the map for the next one", async () => {
    for (let i = 0; i < 300; i++) put(`src/d${i}/a.ts`, 40)
    expect(await buildProjectMap(root, { waitMs: 0 })).toBe("")
    await vi.waitFor(async () => expect(await buildProjectMap(root, { waitMs: 0 })).toContain("300 files"))
  })
  it("a missing folder gives an empty map", async () => { expect(await buildProjectMap(join(root, "none"))).toBe("") })
})
