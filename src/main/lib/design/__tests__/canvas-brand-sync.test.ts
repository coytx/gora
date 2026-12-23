import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parseVariables } from "../../../../shared/design-canvas/format"
import { syncBrandToCanvas } from "../canvas-brand-sync"
import { readCanvas, writeParsedBoard } from "../canvas-store"
import { runCanvasTool } from "../canvas-tool-run"
import { cleanupRoots, tempRoot, toolDeps } from "./helpers"

cleanupRoots()
const BRAND = {
  palette: { bg: "oklch(0.98 0.01 90)", surface: "oklch(0.995 0.005 90)", fg: "oklch(0.25 0.02 60)", muted: "oklch(0.55 0.02 70)", border: "oklch(0.9 0.01 85)", accent: "oklch(0.58 0.14 40)" },
  paletteDark: { bg: "oklch(0.2 0.01 60)", surface: "oklch(0.25 0.012 60)", fg: "oklch(0.95 0.01 90)", muted: "oklch(0.7 0.015 80)", border: "oklch(0.35 0.012 60)", accent: "oklch(0.72 0.13 45)" },
  fonts: { display: "Fraunces", body: "Inter" },
  spacing: { unit: 4, scale: [4, 8, 12, 16, 24, 32] },
  radii: [{ id: "card", px: 10 }],
}

describe("the brand is written into the canvas", () => {
  it("a project without a canvas is left alone", async () => {
    const root = tempRoot()
    expect(await syncBrandToCanvas(root, BRAND)).toMatchObject({ synced: false })
  })
  it("a brand set before the first board is seeded by the canvas tool, its screen gets a draft file, and redrawing an approved board takes the approval back", async () => {
    const root = tempRoot()
    const deps = toolDeps(root, { browser: null } as never) as never
    mkdirSync(join(root, ".gora/design"), { recursive: true })
    writeFileSync(join(root, ".gora/design/brand.json"), JSON.stringify({ key: "brand", essence: "x", tone: "x", prohibitions: [], tokens: [], typeScale: [], rules: [], ...BRAND }))
    const drawn = (await runCanvasTool({ action: "draw", scene: `frame #s Экран 390x844 col screen=screen:web/home\n  text "Привет"` }, { chatId: "c" }, "orchestrator", deps)) as Record<string, any>
    expect(drawn.ok, JSON.stringify(drawn)).toBe(true)
    const vars = parseVariables(readFileSync(join(root, ".gora/design/canvas/variables.json"), "utf8"))
    expect(vars.collections[0]).toMatchObject({ id: "gora:brand" })
    expect(drawn.screensSynced).toEqual(["screen:web/home"])
    expect(JSON.parse(readFileSync(join(root, ".gora/design/screens/web/home.json"), "utf8"))).toMatchObject({ route: "/home" })

    const loaded = await readCanvas(root)
    const board = loaded.doc.boards.find((b) => b.header.id === "s")!
    await writeParsedBoard(root, loaded.doc.index.pages.find((p) => p.id === board.header.page)!.dir, { ...board, header: { ...board.header, status: "approved" } })
    const again = (await runCanvasTool({ action: "draw", into: "s", scene: `rect 10x10` }, { chatId: "c" }, "orchestrator", deps)) as Record<string, any>
    expect(again.ok, JSON.stringify(again)).toBe(true)
    expect((await readCanvas(root)).doc.boards.find((b) => b.header.id === "s")!.header.status).toBe("draft")
  })
  it("variables.json gets the collection Brand, and a board drawn afterwards can use the brand's words", async () => {
    const root = tempRoot()
    const deps = toolDeps(root, { browser: null } as never) as never
    const drawn = (await runCanvasTool({ action: "draw", scene: `frame #s Экран 390x844 col\n  text "Привет"` }, { chatId: "c" }, "orchestrator", deps)) as Record<string, unknown>
    expect(drawn.ok).toBe(true)
    const r = await syncBrandToCanvas(root, BRAND)
    expect(r.synced).toBe(true)
    const vars = parseVariables(readFileSync(join(root, ".gora/design/canvas/variables.json"), "utf8"))
    expect(vars.collections[0]).toMatchObject({ id: "gora:brand" })
    expect(vars.collections[0]!.variables.map((v) => v.name)).toEqual(expect.arrayContaining(["accent", "bg", "space.m", "radius.card", "font.body"]))
    const next = (await runCanvasTool({ action: "draw", into: "s", scene: `frame #card col pad=m r=card fill=$accentSoft` }, { chatId: "c" }, "orchestrator", deps)) as Record<string, any>
    expect(next.ok, JSON.stringify(next)).toBe(true)
    expect(JSON.stringify(next.added)).toMatch(/r=10/)
    expect((next.warnings ?? []).filter((w: { message: string }) => /unknown token/.test(w.message))).toEqual([])
  })
})
