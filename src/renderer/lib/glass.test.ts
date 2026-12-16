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
  it("never blurs the work surface or the message list", () => {
    const rule = css.split("}").find((r) => r.includes("> .gora-main-surface")) ?? ""
    expect(rule).not.toContain("backdrop-filter")
    expect(css).toContain("backdrop-filter")
  })
})
