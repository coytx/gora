import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { sha256Hex } from "../../../../../shared/design"
import type { GenerateResult } from "../generate"
import { MANIFEST_PATH } from "../generate"
import { writeGenerated } from "../write"

const FILE = "src/screens/home.tsx"
const generation = (text: string): GenerateResult => {
  const files = [{ path: FILE, sha256: sha256Hex(text) }]
  return {
    manifest: { files }, screens: [],
    files: [
      { path: FILE, content: text, kind: "screen", owner: "generated" },
      { path: MANIFEST_PATH, content: JSON.stringify({ files }), kind: "manifest", owner: "generated" },
    ],
  } as unknown as GenerateResult
}

describe("writeGenerated with Cyrillic text", () => {
  it("rewrites its own file, and still reports one edited by hand", async () => {
    const root = mkdtempSync(join(tmpdir(), "cg-write-"))
    await writeGenerated(root, generation("export const title = 'Главная'\n"))
    const second = await writeGenerated(root, generation("export const title = 'Рейтинги'\n"))
    expect(second.conflicts).toEqual([])
    expect(readFileSync(join(root, FILE), "utf8")).toContain("Рейтинги")
    writeFileSync(join(root, FILE), "export const title = 'Правка'\n")
    expect((await writeGenerated(root, generation("export const title = 'Новости'\n"))).conflicts).toEqual([FILE])
  })
})
