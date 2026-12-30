import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const home = vi.hoisted(() => ({ dir: "" }))
vi.mock("node:os", async (load) => {
  const os = await load<typeof import("node:os")>()
  return { ...os, homedir: () => home.dir || os.homedir() }
})
const { checkoutsBelowSync, forgetRepoRoots, resolveRepoRoot } = await import("../repo-root")

describe("the repository of a project folder", () => {
  afterEach(() => { home.dir = ""; forgetRepoRoots() })

  it("looks below a project, never below the home folder", () => {
    const root = mkdtempSync(join(tmpdir(), "gora-root-"))
    mkdirSync(join(root, "code", ".git"), { recursive: true })
    writeFileSync(join(root, "code", ".git", "config"), "[core]\n")
    expect(resolveRepoRoot(root)).toBe(join(root, "code"))

    forgetRepoRoots()
    home.dir = root
    expect(checkoutsBelowSync(root)).toEqual([])
    expect(resolveRepoRoot(root)).toBe(root)
  })
})
