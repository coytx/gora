import { describe, expect, it } from "vitest"
import { applyBrandToVariables, brandCollection, brandColorTokens, brandScaleVariables, mixHex, oklchToHex, onColor, scalesOf, type BridgeBrand } from "./brand-bridge"
import { colorResolver, defaultVariables } from "./variables"
import { expandScene, type ExpandCtx } from "./compact"

const BRAND: BridgeBrand = {
  palette: { bg: "oklch(0.98 0.01 90)", surface: "oklch(0.995 0.005 90)", fg: "oklch(0.25 0.02 60)", muted: "oklch(0.55 0.02 70)", border: "oklch(0.9 0.01 85)", accent: "oklch(0.58 0.14 40)" },
  paletteDark: { bg: "oklch(0.2 0.01 60)", surface: "oklch(0.25 0.012 60)", fg: "oklch(0.95 0.01 90)", muted: "oklch(0.7 0.015 80)", border: "oklch(0.35 0.012 60)", accent: "oklch(0.72 0.13 45)" },
  fonts: { display: "Fraunces", body: "Inter", mono: "JetBrains Mono" },
  spacing: { unit: 4, scale: [4, 8, 12, 16, 24, 32] },
  radii: [{ id: "control", px: 6 }, { id: "card", px: 10 }],
  tokens: [{ key: "token:color.accent", type: "color", role: "accent", themes: { light: "#c2562f", dark: "#e08a5f" } }, { key: "token:space.base", type: "spacing", value: "4px" }],
}

describe("brand bridge", () => {
  it("oklch to hex: the ends of the scale and a colour", () => {
    expect(oklchToHex("oklch(1 0 0)")).toBe("#ffffff")
    expect(oklchToHex("oklch(0 0 0)")).toBe("#000000")
    expect(oklchToHex("oklch(62.8% 0.2577 29.23)")).toMatch(/^#f[0-9a-f]0[0-9a-f]00$/) // sRGB red
    expect(oklchToHex("oklch(0.5 0.1 200 / 0.5)")).toMatch(/^#[0-9a-f]{8}$/)
    expect(oklchToHex("nope")).toBeNull()
  })
  it("the palette and the colour tokens with a role become the canvas tokens in both themes; the rest follows from them", () => {
    const t = brandColorTokens(BRAND)
    expect(t.light.accent).toBe("#c2562f") // the token over the palette
    expect(t.dark.accent).toBe("#e08a5f")
    expect(t.light.bg).toMatch(/^#f/)
    expect(t.dark.bg).toMatch(/^#[0-2]/)
    expect(t.light.accentFg).toBe("#ffffff")
    expect(t.light.accentSoft).toMatch(/^#/)
    expect(t.light.surface2).toMatch(/^#/)
    expect(onColor("#ffe066")).toBe("#111111")
    expect(mixHex("#000000", "#ffffff", 0.5)).toBe("#808080")
  })
  it("steps and radii become FLOAT variables: ascending onto the words, radii also by id", () => {
    const v = Object.fromEntries(brandScaleVariables(BRAND).map((x) => [x.name, x.values.light]))
    expect(v).toMatchObject({ "space.xs": 4, "space.s": 8, "space.m": 12, "space.l": 16, "space.xl": 24, "space.2xl": 32, "radius.control": 6, "radius.card": 10, "radius.s": 6, "radius.m": 10 })
  })
  it("the collection Brand comes first, resolves per theme, and leaves the built-in tokens for what the brand does not set", () => {
    const vars = applyBrandToVariables(defaultVariables(), BRAND)
    expect(vars.collections[0]).toMatchObject({ id: "gora:brand", name: "Brand" })
    expect(colorResolver(vars, "light").hex("$accent")).toBe("#c2562f")
    expect(colorResolver(vars, "dark").hex("$accent")).toBe("#e08a5f")
    expect(colorResolver(vars, "light").hex("$danger")).toBe(defaultVariables().collections[0]!.variables.find((x) => x.name === "danger")!.values.light)
    expect(brandCollection(BRAND)!.variables.find((x) => x.name === "font.body")).toMatchObject({ type: "STRING", values: { light: "Inter" } })
    // applying again replaces, applying an empty brand removes
    expect(applyBrandToVariables(vars, BRAND).collections.filter((c) => c.id === "gora:brand")).toHaveLength(1)
    expect(applyBrandToVariables(vars, {}).collections.some((c) => c.id === "gora:brand")).toBe(false)
  })
  it("the size words of the brand reach pad= and r= (and a word the brand names, like r=card)", () => {
    const vars = applyBrandToVariables({ collections: [] }, BRAND)
    const scales = scalesOf(vars)
    expect(scales.radius).toMatchObject({ card: 10, control: 6, s: 6, m: 10 })
    let n = 0
    const ctx: ExpandCtx = { newId: (p) => `${p}${++n}`, claimId: (i) => i, scales }
    const f = expandScene(`frame #f col 100x100 r=card pad=m,l`, ctx).nodes[0]!
    expect(f).toMatchObject({ cornerRadius: 10, paddingTop: 12, paddingRight: 16 })
    // without the brand the built-in words still work
    expect(expandScene(`frame #f col 100x100 r=card`, { newId: (p) => `${p}1`, claimId: (i) => i }).errors[0]!.message).toMatch(/not a size word/)
  })
})
