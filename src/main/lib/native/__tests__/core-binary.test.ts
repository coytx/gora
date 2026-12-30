/** Where the shipped `gora-core` is looked for, and that a Gora without it just has none. */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { findCoreBinary, NativeSupervisor } from "../supervisor"

const root = mkdtempSync(join(tmpdir(), "gora-core-bin-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** A resources folder of the app, with `name` in it as an executable. */
const bin = (dir: string, name?: string): string => {
  const path = join(root, dir)
  mkdirSync(path, { recursive: true })
  if (name) {
    writeFileSync(join(path, name), "#!/bin/sh\n")
    chmodSync(join(path, name), 0o755)
  }
  return path
}

describe("findCoreBinary", () => {
  it("takes the first resources folder that has the binary", () => {
    const empty = bin("empty")
    const shipped = bin("shipped", "gora-core")
    expect(findCoreBinary({}, () => [join(root, "missing"), empty, shipped], "linux")).toBe(join(shipped, "gora-core"))
  })

  it("has none without the binary, and the caller does the work itself", () => {
    const find = () => findCoreBinary({}, () => [bin("empty"), join(root, "missing")], "linux")
    expect(find()).toBeNull()
    expect(new NativeSupervisor({ findBinary: find }).available()).toBe(false)
  })

  it("never falls back to the shipped one when GORA_CORE_BIN names a file that is not there", () => {
    const shipped = bin("shipped", "gora-core")
    expect(findCoreBinary({ GORA_CORE_BIN: join(root, "nope") }, () => [shipped], "linux")).toBeNull()
  })
})
