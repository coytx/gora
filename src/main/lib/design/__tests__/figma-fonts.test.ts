import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { figmaFixtureFile } from "../../../../shared/design-canvas/__tests__/fixtures/figma-fixtures"
import { renderBoard } from "../../../../shared/design-canvas/render"
import type { Board } from "../../../../shared/design-canvas/model"
import { collectFontUsage, downloadGoogleFonts, parseGoogleCss, projectFonts, readFontManifest } from "../figma-fonts"
import { startFakeFigma, type FakeFigma } from "./fake-figma"

let root = ""
let fake: FakeFigma | null = null
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "gora-fonts-")) })
afterEach(async () => { await fake?.close(); fake = null; await rm(root, { recursive: true, force: true }) })
const WOFF = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4, 5, 6, 7, 8])

describe("fonts of an imported file", () => {
  it("reads families, weights and italics off text nodes, runs included; PT Sans is not asked for", () => {
    const board: Board = { header: { id: "b", name: "b", page: "p", x: 0, y: 0 }, nodes: [
      { id: "b", type: "FRAME", name: "b", w: 100, h: 100 },
      { id: "t1", type: "TEXT", name: "t", p: "b", characters: "ab", style: { fontFamily: "Inter", fontWeight: 400 }, styleOverrideTable: { "1": { fontWeight: 700, italic: true } }, characterStyleOverrides: [0, 1] },
      { id: "t2", type: "TEXT", name: "t", p: "b", characters: "x", style: { fontFamily: "Playfair Display", fontWeight: 600 } },
      { id: "t3", type: "TEXT", name: "t", p: "b", characters: "x", style: { fontFamily: "PT Sans", fontWeight: 400 } },
    ] }
    expect(collectFontUsage([board])).toEqual([{ family: "Inter", weights: [400, 700], italic: true }, { family: "Playfair Display", weights: [600], italic: false }])
  })

  it("parses a Google css2 answer: subsets, ranges, weights", () => {
    const css = `/* cyrillic */\n@font-face {\n  font-family: 'Inter';\n  font-style: italic;\n  font-weight: 100 900;\n  src: url(https://fonts.gstatic.com/s/inter/a.woff2) format('woff2');\n  unicode-range: U+0301, U+0400-045F;\n}\n/* latin */\n@font-face {\n  font-family: 'Inter';\n  font-style: normal;\n  font-weight: 400;\n  src: url(https://fonts.gstatic.com/s/inter/b.woff2) format('woff2');\n}`
    expect(parseGoogleCss(css)).toEqual([
      { subset: "cyrillic", weight: "100 900", style: "italic", url: "https://fonts.gstatic.com/s/inter/a.woff2", range: "U+0301, U+0400-045F" },
      { subset: "latin", weight: "400", style: "normal", url: "https://fonts.gstatic.com/s/inter/b.woff2" },
    ])
  })

  it("downloads the families it finds into the project, says which it did not find, and serves them as css", async () => {
    fake = await startFakeFigma({ file: figmaFixtureFile(), fonts: { Inter: WOFF } })
    const env = { cssBase: `${fake.base}/css2`, fileHosts: [fake.host] }
    const r = await downloadGoogleFonts(root, [{ family: "Inter", weights: [400, 700], italic: false }, { family: "Nonexistent Sans", weights: [400], italic: false }], env)
    expect(r.found).toEqual(["Inter"])
    expect(r.missing).toEqual(["Nonexistent Sans"])
    expect(r.files).toBe(2) // cyrillic and latin; the vietnamese subset is not taken
    const m = await readFontManifest(root)
    expect(Object.keys(m.families)).toEqual(["Inter"])
    expect(m.missing).toEqual(["Nonexistent Sans"])
    const stored = m.families.Inter!.faces[0]!
    expect(new Uint8Array(await readFile(join(root, ".gora/design/canvas/media/fonts", stored.file)))).toEqual(WOFF)
    const pf = await projectFonts(root)
    expect(pf.families).toEqual(["Inter"])
    expect(pf.css).toContain("@font-face{font-family:'Inter'")
    expect(pf.css).toContain(Buffer.from(WOFF).toString("base64"))
    // a second run finds them on disk: no new request to the css endpoint
    const before = fake.requests.length
    const again = await downloadGoogleFonts(root, [{ family: "Inter", weights: [400], italic: false }], env)
    expect(again.found).toEqual(["Inter"])
    expect(fake.requests.length).toBe(before)
  })

  it("never fetches from a host that is not the font host, and refuses odd family names", async () => {
    fake = await startFakeFigma({ file: figmaFixtureFile(), fonts: { Inter: WOFF } })
    const r = await downloadGoogleFonts(root, [{ family: "Inter", weights: [400], italic: false }, { family: "x/../../etc", weights: [400], italic: false }], { cssBase: `${fake.base}/css2`, fileHosts: ["fonts.gstatic.com"] })
    expect(r.files).toBe(0)
    expect(r.missing.sort()).toEqual(["Inter", "x/../../etc"])
    expect(fake.requests.some((q) => q.path.startsWith("/font/"))).toBe(false)
  })

  it("the renderer draws a downloaded family in itself with Geist and PT Sans behind it, and any other family in Geist", () => {
    const board: Board = { header: { id: "b", name: "b", page: "p", x: 0, y: 0 }, nodes: [
      { id: "b", type: "FRAME", name: "b", w: 200, h: 100 },
      { id: "t1", type: "TEXT", name: "t", p: "b", x: 0, y: 0, w: 100, h: 20, characters: "Hi", style: { fontFamily: "Inter", fontWeight: 400, fontSize: 14, textAutoResize: "HEIGHT" } },
      { id: "t2", type: "TEXT", name: "t", p: "b", x: 0, y: 30, w: 100, h: 20, characters: "Hi", style: { fontFamily: "Other", fontWeight: 400, fontSize: 14 } },
    ] }
    const fonts = (opts: object) => JSON.stringify(renderBoard(board, opts)).match(/font-family":"[^"]+/g) ?? []
    expect(fonts({ fonts: ["Inter"] })).toContain(`font-family":"'Inter', 'Geist', 'PT Sans'`)
    expect(fonts({}).every((f) => f === `font-family":"'Geist', 'PT Sans'`)).toBe(true)
    expect(fonts({ fonts: ["Inter"] }).filter((f) => f.includes("Other"))).toEqual([])
  })
})
