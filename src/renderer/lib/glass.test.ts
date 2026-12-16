import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { resolveGlass } from "./glass"

const css = readFileSync(fileURLToPath(new URL("../styles/glass.css", import.meta.url)), "utf8")

describe("glass", () => {
  it("is on only in dark, when enabled and transparency is not reduced", () => {
    expect(resolveGlass({ enabled: true, dark: true, reducedTransparency: false, electronMac: false }).on).toBe(true)
    expect(resolveGlass({ enabled: false, dark: true, reducedTransparency: false, electronMac: false }).on).toBe(false)
    expect(resolveGlass({ enabled: true, dark: false, reducedTransparency: false, electronMac: false }).on).toBe(false)
    expect(resolveGlass({ enabled: true, dark: true, reducedTransparency: true, electronMac: false }).on).toBe(false)
  })
  it("uses the OS backdrop on the Mac app and the mesh everywhere else", () => {
    expect(resolveGlass({ enabled: true, dark: true, reducedTransparency: false, electronMac: true }).surface).toBe("native")
    expect(resolveGlass({ enabled: true, dark: true, reducedTransparency: false, electronMac: false }).surface).toBe("mesh")
  })
  it("makes only the window background glass: no backdrop-filter, panels stay solid", () => {
    expect(css).not.toContain("backdrop-filter")
    const rules = css.split("}")
    const stage = rules.find((r) => r.includes("[data-dashboard-surface],") && r.includes(".gora-statusbar")) ?? ""
    expect(stage).toContain("background: transparent")
    // the panels, the composer and the popovers are never given a transparent fill
    for (const rule of rules.filter((r) => /gora-main-sidebar|gora-main-surface|composer|popover/.test(r.split("{")[0] ?? ""))) {
      expect(rule).not.toMatch(/background:\s*transparent/)
    }
  })
})
