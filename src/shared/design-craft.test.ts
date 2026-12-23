import { describe, it, expect } from "vitest"
import { CRAFT_FILES, CRAFT_FILE_IDS, CRAFT_BY_ROLE, craftText, buildDesignGuide } from "./design-craft"

describe("design-craft", () => {
  it("has six files in order", () => {
    expect(CRAFT_FILES.map((f) => f.id)).toEqual([...CRAFT_FILE_IDS])
  })
  it("rules are sane", () => {
    for (const f of CRAFT_FILES) {
      expect(f.rules.length).toBeGreaterThanOrEqual(5)
      expect(f.rules.length).toBeLessThanOrEqual(8)
      expect(f.sources.length).toBeGreaterThanOrEqual(1)
      for (const s of [...f.sources, f.title, ...f.rules]) expect(s).not.toContain("design-systems")
      for (const r of f.rules) {
        expect(r.trim().length).toBeGreaterThan(0)
        expect(r).not.toContain("\n")
        expect(r.length).toBeLessThanOrEqual(200)
      }
    }
  })
  it("role sets", () => {
    expect(CRAFT_BY_ROLE.executor).toEqual([...CRAFT_FILE_IDS])
    expect(CRAFT_BY_ROLE.orchestrator.length).toBeLessThan(CRAFT_BY_ROLE.executor.length)
    for (const id of CRAFT_BY_ROLE.orchestrator) expect(CRAFT_BY_ROLE.executor).toContain(id)
  })
  it("craftText is deterministic and complete", () => {
    for (const role of ["orchestrator", "executor"] as const) {
      const t = craftText(role)
      expect(craftText(role)).toBe(t)
      for (const f of CRAFT_FILES.filter((x) => CRAFT_BY_ROLE[role].includes(x.id))) {
        expect(t).toContain(`## craft/${f.id}: ${f.title}`)
        for (const r of f.rules) expect(t).toContain(`- ${r}`)
      }
    }
  })
  it("guide limits and content", () => {
    const o = buildDesignGuide("orchestrator")
    const e = buildDesignGuide("executor")
    expect(o.length).toBeLessThanOrEqual(5100)
    expect(e.length).toBeLessThanOrEqual(5100)
    expect(o).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    expect(e).not.toMatch(/\d{4}-\d{2}-\d{2}/)
    // the order is: study -> extract for a UI project -> ONE brand with a rationale; there is no set of directions to choose from
    expect(o).toContain("set_brand")
    expect(o).toContain("replace:true")
    expect(o).toContain("rationale {why, projectDetail")
    expect(o.indexOf("study the project")).toBeLessThan(o.indexOf("extract"))
    expect(o.indexOf("extract")).toBeLessThan(o.indexOf("ONE set_brand"))
    expect(o).not.toContain("propose_brand")
    expect(o).not.toMatch(/2-3|three directions|directions/i)
    expect(e).not.toContain("propose_brand")
    const idx = ["claim", "get", "refresh", "check", "attach_shot", "release"].map((w) => e.indexOf(w))
    expect(idx.every((i) => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
  })
})
