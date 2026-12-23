import { describe, expect, it } from "vitest"
import { brandSchema, DESIGN_CHECKS, type DesignBrand, type DesignModel } from "./design"
import {
  checkAccentDefault, checkBrandComplete, checkBrandEffects, checkBrandGeneric, checkBrandRationale, checkRationaleQuality, hexToLch, isIndigoViolet, oklchToLch,
} from "./design-brand-rules"
import { runModelChecks } from "./design-checks"

const oklchPalette = (accent: string, neutral = "oklch(0.5 0.02 190)") => ({
  bg: "oklch(0.99 0.004 190)", surface: "oklch(0.97 0.006 190)", fg: "oklch(0.2 0.02 190)", muted: neutral, border: "oklch(0.9 0.01 190)", accent,
})
/** A synthetic brand that passes every brand rule; each test breaks one thing. */
const brand = (over: Record<string, unknown> = {}): DesignBrand =>
  brandSchema.parse({
    key: "brand", essence: "FIXTURE tool for reading a widget catalogue all day", tone: "plain", prohibitions: [], tokens: [], typeScale: [], radii: [], rules: [],
    summary: "FIXTURE: a plain widget catalogue tool.",
    palette: oklchPalette("oklch(0.55 0.1 190)"), paletteDark: oklchPalette("oklch(0.72 0.1 190)"),
    fonts: { display: "Fixture Display", body: "Fixture Text" }, mood: "FIXTURE",
    directionRules: ["rule one is observable", "rule two is observable", "rule three is observable"],
    rationale: {
      why: "FIXTURE ONLY: the catalogue tool is read all day by people who compare widgets, so a quiet accent over tinted neutrals keeps the page steady.",
      projectDetail: "FIXTURE ONLY: the catalogue lists exactly seventeen widgets and the brand marks the seventeenth.",
      sources: ["fixtures/catalogue.md"], basedOn: "new",
    },
    ...over,
  })
const model = (b: DesignBrand | null, extra: Partial<DesignModel> = {}): DesignModel => ({ manifest: null, brand: b, components: [], screens: [], journeys: [], ...extra })
const colour = (key: string, light: string, dark: string, role: string) => ({ key, type: "color", role, themes: { light, dark } })

describe("brand rule catalogue", () => {
  it("adds the stage 1 rules with the severities the spec asks for", () => {
    const sev = (id: string) => DESIGN_CHECKS.find((c) => c.id === id)
    expect(sev("brand.rationale")).toMatchObject({ stage: 1, severity: "block" })
    expect(sev("brand.complete")).toMatchObject({ stage: 1, severity: "block" })
    expect(sev("brand.effects")).toMatchObject({ stage: 1, severity: "warn" })
    expect(sev("brand.accent-default")).toMatchObject({ stage: 1, severity: "block" })
    expect(sev("brand.generic")).toMatchObject({ stage: 1, severity: "warn" })
    expect(sev("brand.rationale-quality")).toMatchObject({ stage: 1, severity: "warn" })
    expect(sev("brand.ignores-scan")).toMatchObject({ stage: 1, severity: "warn" })
  })

  it("a complete, specific, own-coloured brand passes every rule", () => {
    const reports = runModelChecks(model(brand()))
    expect(reports.filter((r) => r.id.startsWith("brand.") && r.violations.length)).toEqual([])
  })

  it("no brand, no violations: an empty project is not blocked by brand rules", () => {
    expect(runModelChecks(model(null)).filter((r) => r.violations.length)).toEqual([])
  })
})

describe("brand.rationale (block)", () => {
  it("blocks a brand without a rationale, naming what to add", () => {
    const v = checkBrandRationale(model(brand({ rationale: undefined })))
    expect(v).toHaveLength(1)
    expect(v[0]).toMatchObject({ where: "brand" })
    expect(v[0]!.message).toMatch(/no rationale/)
    expect(v[0]!.fix).toMatch(/why, projectDetail, sources, basedOn/)
  })
  it("blocks an empty rationale object the same way", () => {
    expect(checkBrandRationale(model(brand({ rationale: {} })))).toHaveLength(1)
  })
  it("blocks a missing projectDetail and a missing why, separately", () => {
    const noDetail = checkBrandRationale(model(brand({ rationale: { why: "a reason that is long enough to count here", sources: ["a.md"], basedOn: "new" } })))
    expect(noDetail.map((v) => v.message)).toEqual(["The rationale has no projectDetail"])
    const noWhy = checkBrandRationale(model(brand({ rationale: { projectDetail: "a concrete detail only here", basedOn: "new" } })))
    expect(noWhy.map((v) => v.message)).toEqual(["The rationale has no why"])
    expect(checkBrandRationale(model(brand({ rationale: { why: "  ", projectDetail: "  ", sources: [], basedOn: "new" } })))).toHaveLength(2)
  })
  it("is reported as blocking by the runner, and design.json can lower it", () => {
    const b = brand({ rationale: undefined })
    const hit = runModelChecks(model(b)).find((r) => r.id === "brand.rationale")!
    expect(hit).toMatchObject({ severity: "block" })
    expect(hit.violations).toHaveLength(1)
    const lowered = runModelChecks(model(b, { manifest: { version: 1, apps: [], checks: { "brand.rationale": "warn" } } })).find((r) => r.id === "brand.rationale")!
    expect(lowered.severity).toBe("warn")
    const off = runModelChecks(model(b, { manifest: { version: 1, apps: [], checks: { "brand.rationale": "off" } } }))
    expect(off.find((r) => r.id === "brand.rationale")).toBeUndefined()
  })
})

describe("brand.complete (block)", () => {
  it("blocks a missing palette, dark palette, fonts and rules", () => {
    expect(checkBrandComplete(model(brand({ palette: undefined, paletteDark: undefined }))).map((v) => v.message)).toEqual(["The brand has no palette", "The brand has 3 directionRules; it needs 3-5"].slice(0, 1))
    expect(checkBrandComplete(model(brand({ paletteDark: undefined }))).map((v) => v.message)).toEqual(["The brand has no dark palette"])
    expect(checkBrandComplete(model(brand({ fonts: undefined }))).map((v) => v.message)).toEqual(["The brand has no fonts"])
    expect(checkBrandComplete(model(brand({ directionRules: undefined }))).map((v) => v.message)).toEqual(["The brand has 0 directionRules; it needs 3-5"])
  })
  it("reports every gap of a bare brand of the earlier format", () => {
    const bare = brandSchema.parse({ key: "brand", essence: "e", tone: "t", prohibitions: [], tokens: [], typeScale: [], radii: [], rules: [] })
    expect(checkBrandComplete(model(bare)).map((v) => v.message)).toEqual(["The brand has no palette", "The brand has no fonts", "The brand has 0 directionRules; it needs 3-5"])
    expect(checkBrandRationale(model(bare))).toHaveLength(1)
  })
})

describe("brand.effects (block): gradient and glow tokens", () => {
  const tok = (key: string, type: string, value: string, note?: string) => ({ key, type, value, ...(note ? { note } : {}) })
  it("blocks a gradient token, a glow token and a wide shadow with no offset", () => {
    const b = brand({ tokens: [tok("token:color.hero-gradient", "other", "linear-gradient(red, blue)"), tok("token:shadow.glow", "shadow", "0 4px 8px rgba(0,0,0,.2)"), tok("token:shadow.halo", "shadow", "0 0 24px rgba(99,102,241,.6)"), tok("token:other.fill", "other", "x", "a soft gradient fill")] })
    const v = checkBrandEffects(model(b))
    expect(v.map((x) => x.where).sort()).toEqual(["token:color.hero-gradient", "token:other.fill", "token:shadow.glow", "token:shadow.halo"])
    expect(v[0]!.fix).toMatch(/remove the token/)
  })
  it("leaves an ordinary shadow and a rule that forbids gradients alone", () => {
    const b = brand({ tokens: [tok("token:shadow.card", "shadow", "0 1px 2px rgba(0,0,0,.12)"), tok("token:shadow.pop", "shadow", "0 8px 24px rgba(0,0,0,.2)")], prohibitions: ["no gradients, no glow"] })
    expect(checkBrandEffects(model(b))).toEqual([])
  })
  it("also reads the tokens of an app override", () => {
    const b = brand({ overrides: [{ app: "web", tokens: [tok("token:color.glow-edge", "other", "x")] }] })
    expect(checkBrandEffects(model(b)).map((x) => x.where)).toEqual(["token:color.glow-edge"])
  })
})

describe("brand.accent-default (block): the default indigo and violet", () => {
  it("finds the hue range of indigo and violet at real chroma, and not a teal, a red or a grey", () => {
    for (const c of ["oklch(0.585 0.233 277)", "oklch(0.606 0.25 293)", "oklch(0.546 0.245 262)"]) expect(isIndigoViolet(oklchToLch(c)!), c).toBe(true)
    for (const c of ["oklch(0.55 0.1 190)", "oklch(0.62 0.2 25)", "oklch(0.6 0.04 280)", "oklch(0.7 0.15 150)"]) expect(isIndigoViolet(oklchToLch(c)!), c).toBe(false)
  })
  it("converts a hex colour to OKLch for the token check", () => {
    const l = hexToLch("#6366f1")!
    expect(l.h).toBeGreaterThan(270)
    expect(l.h).toBeLessThan(285)
    expect(l.c).toBeGreaterThan(0.18)
    expect(hexToLch("#777")!.c).toBeLessThan(0.01)
    expect(hexToLch("not a colour")).toBeNull()
  })
  it("blocks an indigo or violet palette accent, light or dark", () => {
    const light = checkAccentDefault(model(brand({ palette: oklchPalette("oklch(0.585 0.233 277)") })))
    expect(light).toHaveLength(1)
    expect(light[0]!.message).toMatch(/default indigo or violet/)
    expect(light[0]!.message).toMatch(/light palette/)
    const dark = checkAccentDefault(model(brand({ paletteDark: oklchPalette("oklch(0.7 0.2 293)") })))
    expect(dark[0]!.message).toMatch(/dark palette/)
  })
  it("blocks the Tailwind indigo and violet hex values in accent tokens", () => {
    for (const hex of ["#6366f1", "#4f46e5", "#8b5cf6", "#7c3aed", "#a855f7"]) {
      const b = brand({ tokens: [colour("token:color.accent", hex, "#ffffff", "accent")] })
      expect(checkAccentDefault(model(b)), hex).toHaveLength(1)
    }
  })
  it("lets a brand through when it comes from the project, or its rationale names the colour", () => {
    const violet = { palette: oklchPalette("oklch(0.585 0.233 277)") }
    expect(checkAccentDefault(model(brand({ ...violet, rationale: { ...brand().rationale, basedOn: "extracted" } })))).toEqual([])
    expect(checkAccentDefault(model(brand({ ...violet, rationale: { ...brand().rationale, basedOn: "owner-reference" } })))).toEqual([])
    expect(checkAccentDefault(model(brand({ ...violet, rationale: { ...brand().rationale, why: "The seventeenth widget is violet on the printed catalogue, so the accent is a violet taken from it." } })))).toEqual([])
    expect(checkAccentDefault(model(brand({ ...violet, rationale: { ...brand().rationale, projectDetail: "Акцент фиолетовый: так отмечен семнадцатый виджет в каталоге." } })))).toEqual([])
  })
  it("a word for another hue does not excuse it: naming teal does not explain a violet accent", () => {
    const b = brand({ palette: oklchPalette("oklch(0.585 0.233 277)"), rationale: { ...brand().rationale, why: "A quiet teal would suit the catalogue tool, which people read all day, so the accent stays calm and steady." } })
    expect(checkAccentDefault(model(b))).toHaveLength(1)
  })
  it("does not take a word inside another word for the colour", () => {
    const violet = { palette: oklchPalette("oklch(0.585 0.233 277)") }
    // "синхронизация" contains "син" but is not the colour
    const b = brand({ ...violet, rationale: { ...brand().rationale, why: "Синхронизация данных идёт весь день, поэтому интерфейс спокойный и ровный, без лишних деталей." } })
    expect(checkAccentDefault(model(b))).toHaveLength(1)
  })
})

describe("brand.generic (warn): the default font stack and grey plus one blue", () => {
  it("warns when both fonts are the default stack and the rationale does not mention them", () => {
    const v = checkBrandGeneric(model(brand({ fonts: { display: "Inter", body: "system-ui, sans-serif" } })))
    expect(v).toHaveLength(1)
    expect(v[0]!.message).toMatch(/default stack/)
    expect(checkBrandGeneric(model(brand({ fonts: { display: "Helvetica Neue", body: "Arial" } })))).toHaveLength(1)
  })
  it("does not warn when one face is a real choice, or the rationale explains the default", () => {
    expect(checkBrandGeneric(model(brand({ fonts: { display: "Fixture Display", body: "Inter" } })))).toEqual([])
    const explained = brand({ fonts: { display: "Inter", body: "Inter" }, rationale: { ...brand().rationale, projectDetail: "FIXTURE ONLY: Inter is kept because the catalogue's printed tables already use it." } })
    expect(checkBrandGeneric(model(explained))).toEqual([])
  })
  it("warns on a grey palette with one blue accent that the rationale does not tie to the project", () => {
    const grey = (accent: string) => ({
      bg: "oklch(0.99 0 0)", surface: "oklch(0.97 0 0)", fg: "oklch(0.2 0 0)", muted: "oklch(0.5 0 0)", border: "oklch(0.9 0 0)", accent,
    })
    const v = checkBrandGeneric(model(brand({ palette: grey("oklch(0.62 0.16 240)") })))
    expect(v).toHaveLength(1)
    expect(v[0]!.message).toMatch(/neutral grey plus one blue/)
    // tinted neutrals are a decision
    expect(checkBrandGeneric(model(brand({ palette: { ...grey("oklch(0.62 0.16 240)"), bg: "oklch(0.98 0.03 90)", surface: "oklch(0.95 0.04 90)", border: "oklch(0.88 0.05 90)" } })))).toEqual([])
    // a teal accent over grey is not "the one blue" hue
    expect(checkBrandGeneric(model(brand({ palette: grey("oklch(0.62 0.12 180)") })))).toEqual([])
    // the rationale names the blue
    expect(checkBrandGeneric(model(brand({ palette: grey("oklch(0.62 0.16 240)"), rationale: { ...brand().rationale, why: "The blue is the blue of the catalogue's printed binding, which people already associate with the seventeen widgets." } })))).toEqual([])
    // a brand taken from the project's own code is the project's pick
    expect(checkBrandGeneric(model(brand({ palette: grey("oklch(0.62 0.16 240)"), rationale: { ...brand().rationale, basedOn: "extracted" } })))).toEqual([])
  })
  it("leaves the indigo case to brand.accent-default: one finding per problem", () => {
    const grey = { bg: "oklch(0.99 0 0)", surface: "oklch(0.97 0 0)", fg: "oklch(0.2 0 0)", muted: "oklch(0.5 0 0)", border: "oklch(0.9 0 0)", accent: "oklch(0.55 0.24 268)" }
    expect(checkBrandGeneric(model(brand({ palette: grey })))).toEqual([])
    expect(checkAccentDefault(model(brand({ palette: grey })))).toHaveLength(1)
  })
})

describe("brand.rationale-quality (warn): a rationale that fits any product", () => {
  const withRationale = (r: Record<string, unknown>) => model(brand({ rationale: { ...brand().rationale, ...r } }), { screens: [] })
  it("passes the specific fixture rationale", () => {
    expect(checkRationaleQuality(model(brand()))).toEqual([])
  })
  it("says nothing when there is no rationale: that is brand.rationale's finding", () => {
    expect(checkRationaleQuality(model(brand({ rationale: undefined })))).toEqual([])
  })
  it("warns about missing sources and a missing basedOn", () => {
    const v = checkRationaleQuality(withRationale({ sources: [], basedOn: undefined }))
    expect(v.map((x) => x.message)).toEqual(["The rationale names no sources", "The rationale does not say what the brand is based on"])
  })
  it("warns about a short why, a short or repeated projectDetail", () => {
    expect(checkRationaleQuality(withRationale({ why: "Looks good." })).map((x) => x.message)[0]).toMatch(/characters: too short/)
    expect(checkRationaleQuality(withRationale({ projectDetail: "Blue." })).map((x) => x.message)[0]).toMatch(/names no concrete detail/)
    const same = "The brand is calm because the product is calm, and that is the whole reason."
    expect(checkRationaleQuality(withRationale({ why: same, projectDetail: same })).map((x) => x.message)).toContain("The projectDetail repeats the why word for word")
  })
  it("warns when the why leans on generic words", () => {
    const v = checkRationaleQuality(withRationale({ why: "A modern, clean and professional look that feels intuitive for everyone who opens the product." }))
    expect(v.map((x) => x.message).join("\n")).toMatch(/generic words \(modern, clean, professional, intuitive\)/)
  })
  it("warns when the why shares no word with what the project says about itself", () => {
    const m = model(brand({ rationale: { ...brand().rationale, why: "Azure gradients evoke oceans and horizons for travellers across continents, bringing calm to every voyage.", projectDetail: "Every voyage ends with a lighthouse mark in the corner." } }), {
      screens: [{ key: "screen:web/orders.list", name: "Orders", route: "/orders", purpose: "See today's orders and cancel one", regions: [], states: [], data: [], actions: [] } as never],
      components: [{ key: "component:button", purpose: "Primary action of the catalogue", uses: [], states: [] } as never],
    })
    expect(checkRationaleQuality(m).map((x) => x.message).join("\n")).toMatch(/shares no words/)
    // the same why with one of the project's own words is fine
    const ok = model(brand({ rationale: { ...brand().rationale, why: "Azure gradients evoke oceans and horizons for travellers; the catalogue of widgets stays calm and readable all day.", projectDetail: "Every voyage ends with a lighthouse mark in the corner." } }), { screens: m.screens, components: m.components })
    expect(checkRationaleQuality(ok)).toEqual([])
  })
})
