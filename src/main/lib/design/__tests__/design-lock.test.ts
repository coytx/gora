import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { withDesignLock } from "../store"
import { editBrandColor } from "../brand-colors"
import { runCanvasTool } from "../canvas-tool-run"
import { runDesignTool } from "../tool-run"
import { cleanupRoots, completeBrandFixture, tempRoot, toolDeps } from "./helpers"

cleanupRoots()
describe("the lock of the design folder", () => {
  it("a step inside a call takes it again without waiting for itself; another call waits its turn", async () => {
    const seen: string[] = []
    const a = withDesignLock("/r", async () => { await withDesignLock("/r", async () => { seen.push("inner") }); await new Promise((r) => setTimeout(r, 10)); seen.push("outer") })
    const b = withDesignLock("/r", async () => { seen.push("next") })
    await Promise.all([a, b])
    expect(seen).toEqual(["inner", "outer", "next"])
  })
  it("a new brand reaches the canvas and the call answers", { timeout: 8000 }, async () => {
    const root = tempRoot()
    mkdirSync(join(root, ".gora"), { recursive: true })
    const deps = toolDeps(root, { browser: null } as never) as never
    expect((await runCanvasTool({ action: "draw", scene: "frame #a Экран 390x844 col\n  text \"Привет\"" }, { chatId: "c" }, "orchestrator", deps)).ok).toBe(true)
    const { key: _key, ...data } = completeBrandFixture() as Record<string, unknown>
    const r = await runDesignTool({ action: "set_brand", data } as never, { chatId: "c" } as never, "orchestrator", deps)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    const file = join(root, ".gora/design/canvas/variables.json")
    expect(existsSync(file) && readFileSync(file, "utf8")).toContain("gora:brand")
  })
  it("the owner changes a colour and adds an own one: both are on the canvas; one in use is not taken away", async () => {
    const root = tempRoot()
    mkdirSync(join(root, ".gora"), { recursive: true })
    const deps = toolDeps(root, { browser: null } as never) as never
    const { key: _key, ...data } = completeBrandFixture() as Record<string, unknown>
    expect((await runDesignTool({ action: "set_brand", data } as never, { chatId: "c" } as never, "orchestrator", deps)).ok).toBe(true)
    await runCanvasTool({ action: "draw", scene: "frame #a Экран 390x844 col\n  rect 100x100 fill=$accent" }, { chatId: "c" }, "orchestrator", deps)
    await editBrandColor(root, { name: "accent", light: "#b23f06", dark: "#ff7a33" })
    const { brand } = await editBrandColor(root, { name: "cover-fg", light: "#ffffff", dark: "#eeeeee" })
    expect(brand.palette!.accent).toMatch(/^oklch\(0\.5/)
    const vars = JSON.parse(readFileSync(join(root, ".gora/design/canvas/variables.json"), "utf8")) as { collections: Array<{ variables: Array<{ name: string; values: Record<string, unknown> }> }> }
    const of = (name: string) => vars.collections[0]!.variables.find((v) => v.name === name)?.values
    expect(of("accent")).toEqual({ light: "#b23f06", dark: "#ff7a33" })
    expect(of("coverFg")).toEqual({ light: "#ffffff", dark: "#eeeeee" })
    const scene = await runCanvasTool({ action: "draw", scene: "frame #b Два 390x844 col\n  rect 100x100 fill=$coverFg" }, { chatId: "c" }, "orchestrator", deps)
    expect(scene.ok, JSON.stringify(scene)).toBe(true)
    await expect(editBrandColor(root, { name: "coverFg", remove: true })).rejects.toThrow("$coverFg: 1")
    await runCanvasTool({ action: "delete", id: "b" }, { chatId: "c" }, "orchestrator", deps)
    expect((await editBrandColor(root, { name: "coverFg", remove: true })).brand.tokens.some((t) => t.key.includes("cover"))).toBe(false)
  })
})
