import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

import { watchFolders } from "../files"

describe("watchFolders", () => {
  it("reports changes in nested and new folders without watching dependency trees", async () => {
    const root = await mkdtemp(join(tmpdir(), "gora-files-watch-"))
    await mkdir(join(root, "src", "deep"), { recursive: true })
    await mkdir(join(root, "node_modules", "x"), { recursive: true })
    const seen = new Set<string>()
    const stop = watchFolders(root, (name) => { seen.add(name) })
    const touch = (path: string) => writeFile(join(root, path), String(Math.random()))
    try {
      await vi.waitFor(async () => { await touch("src/deep/a.ts"); expect(seen).toContain("src/deep/a.ts") })
      await mkdir(join(root, "src", "later"))
      await vi.waitFor(async () => { await touch("src/later/b.ts"); expect(seen).toContain("src/later/b.ts") })
      await touch("node_modules/x/y.js")
      await touch("src/deep/c.ts")
      await vi.waitFor(() => expect(seen).toContain("src/deep/c.ts"))
      expect(seen).not.toContain("node_modules/x/y.js")
    } finally {
      stop()
      await rm(root, { recursive: true, force: true })
    }
  })
})
