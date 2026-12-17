import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { REASONING_LEVELS } from "../../../shared/model-config"
import { BRAIN_FOLDS, BRAIN_TIERS, brainTierForLevel, brainTierPaths, ULTRACODE_BOLT, ULTRACODE_BRAIN } from "./brain-geometry"
import { BrainLevels, Ultracode, brainLevelIcon } from "./brain-levels"

const drawing = (icon: unknown) => renderToStaticMarkup(createElement(icon as never)).replace(/^<svg[^>]*>/, "")
const numbers = (d: string) => (d.match(/-?\d+(\.\d+)?/g) ?? []).map(Number)
/** Mirrors a path about x = 12; an arc's sweep flag flips with it. Enough for the M / A / V / H commands the brain uses. */
const mirror = (d: string) =>
  d.replace(/([MAVH])([^MAVHZ]*)/g, (_, cmd: string, args: string) => {
    const n = args.trim().split(/[\s,]+/).map(Number)
    const x = (v: number) => +(24 - v).toFixed(2)
    if (cmd === "M") return `M${x(n[0])} ${n[1]}`
    if (cmd === "H") return `H${x(n[0])}`
    if (cmd === "V") return `V${n[0]}`
    return `A${n[0]} ${n[1]} ${n[2]} ${n[3]} ${1 - n[4]} ${x(n[5])} ${n[6]}`
  })

describe("brain level icons", () => {
  it("draws one distinct brain per tier on one silhouette, with more folds at each step", () => {
    expect(BrainLevels).toHaveLength(BRAIN_TIERS)
    expect(new Set(BrainLevels.map(drawing)).size).toBe(BRAIN_TIERS)
    const outline = brainTierPaths(1)[0]
    expect(outline.endsWith("Z")).toBe(true)
    for (let tier = 1; tier < BRAIN_TIERS; tier++) expect(brainTierPaths(tier)[0]).toBe(outline)
    // 1 = outline and the two fissure ends, 2 = outline and the whole fissure, then fold pairs on top
    expect(brainTierPaths(1)).toHaveLength(3)
    expect(brainTierPaths(2)).toHaveLength(2)
    expect(BRAIN_FOLDS).toEqual([0, 0, 0, 1, 2, 3, 5])
    for (let tier = 2; tier < BRAIN_TIERS; tier++) {
      expect(brainTierPaths(tier)).toHaveLength(2 + 2 * BRAIN_FOLDS[tier])
      // every tier keeps all the folds of the one before it
      if (tier > 2) for (const d of brainTierPaths(tier - 1)) expect(brainTierPaths(tier)).toContain(d)
    }
  })

  it("mirrors every fold in the other hemisphere and stays inside the 24 grid's live area", () => {
    const folds = brainTierPaths(BRAIN_TIERS - 1).slice(2)
    for (let i = 0; i < folds.length; i += 2) expect(mirror(folds[i])).toBe(folds[i + 1])
    for (let tier = 0; tier < BRAIN_TIERS; tier++)
      for (const d of brainTierPaths(tier)) {
        const n = numbers(d.replace(/A[\d.]+ [\d.]+ 0 [01] [01]/g, "A"))
        for (const v of n) { expect(v).toBeGreaterThanOrEqual(2); expect(v).toBeLessThanOrEqual(22) }
      }
  })

  it("keeps the folds symmetric top to bottom: a straight middle fold, mirrored upper and lower ones, inner ticks between the rows", () => {
    const [, , upper, , middle, , lower, , innerUpper, , innerLower] = brainTierPaths(BRAIN_TIERS - 1)
    // the lower fold is the upper one mirrored about y = 12 (the arc's sweep flag flips with it)
    const flip = (d: string) => d.replace(/M([\d.]+) ([\d.]+)A([\d.]+) ([\d.]+) 0 0 ([01]) ([\d.]+) ([\d.]+)/, (_, x, y, r, r2, s, x2, y2) => `M${x} ${+(24 - y).toFixed(2)}A${r} ${r2} 0 0 ${1 - s} ${x2} ${+(24 - y2).toFixed(2)}`)
    expect(flip(upper)).toBe(lower)
    // the middle fold bisects the side cusp: a horizontal stroke from the cusp at y = 12
    expect(middle).toBe("M3.7 12H7.5")
    expect(brainTierPaths(1)[0]).toContain("3.7 12A")
    // the inner ticks start on the fissure, and their rows fall between the rows where the outer folds end
    const rows = [numbers(upper).at(-1)!, 12, numbers(lower).at(-1)!]
    const ticks = [innerUpper, innerLower].map((d) => { expect(d).toMatch(/^M12 [\d.]+H[\d.]+$/); return numbers(d)[1] })
    expect(ticks[0]).toBeGreaterThan(rows[0]); expect(ticks[0]).toBeLessThan(rows[1])
    expect(ticks[1]).toBeGreaterThan(rows[1]); expect(ticks[1]).toBeLessThan(rows[2])
    expect(ticks[0] + ticks[1]).toBe(24)
    // no two fold ends of one hemisphere come closer than 2.75 units (stroke 1.75 leaves a clear unit between them)
    const ends = [upper, middle, lower, innerUpper, innerLower].map((d) => { const n = numbers(d); return d.includes("H") ? [n[2], n[1]] : [n.at(-2)!, n.at(-1)!] })
    for (let a = 0; a < ends.length; a++) for (let b = a + 1; b < ends.length; b++) expect(Math.hypot(ends[a][0] - ends[b][0], ends[a][1] - ends[b][1])).toBeGreaterThanOrEqual(2.75)
  })

  it("strikes the off brain out with a full-diagonal slash that the bare outline makes room for", () => {
    const off = brainTierPaths(0)
    expect(off).toHaveLength(3)
    expect(off).toContain("M3 3L21 21")
    expect(off.some((d) => d.endsWith("Z"))).toBe(false)
    // both ends of each outline piece stop 2.5 units from the slash (the line x = y)
    for (const d of off.slice(0, 2)) {
      const n = numbers(d)
      for (const [x, y] of [[n[0], n[1]], [n[n.length - 2], n[n.length - 1]]]) expect(Math.abs(x - y) / Math.SQRT2).toBeCloseTo(2.5, 1)
    }
    expect(drawing(BrainLevels[0])).not.toContain("stroke-dasharray")
  })

  it("maps every reasoning level to a brain, deeper levels to more folded ones", () => {
    const order = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
    const tiers = order.map((level) => brainTierForLevel(level) as number)
    expect(tiers).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(brainTierForLevel("off")).toBe(0)
    expect(brainTierForLevel("on")).toBe(brainTierForLevel("medium"))
    expect(brainTierForLevel(null)).toBe(brainTierForLevel("medium"))
    for (const level of REASONING_LEVELS) expect(BrainLevels).toContain(brainLevelIcon(level))
    expect(brainLevelIcon("max")).toBe(BrainLevels[BRAIN_TIERS - 1])
    expect(brainLevelIcon("off")).toBe(BrainLevels[0])
    expect(brainLevelIcon("something-new")).toBe(BrainLevels[3])
  })

  it("draws Ultracode as the brain of the levels with a bolt in it", () => {
    const html = drawing(Ultracode)
    // the same outline as every level, at its full size, and nothing of the folds
    expect(ULTRACODE_BRAIN).toEqual([brainTierPaths(1)[0]])
    for (const d of [...ULTRACODE_BRAIN, ULTRACODE_BOLT]) expect(html).toContain(d)
    expect(html.match(/<path/g)).toHaveLength(2)
    expect(html).not.toContain("<circle")
    // the bolt: three straight strokes, point-symmetric about the centre, with a level jog through it
    expect(ULTRACODE_BOLT).toMatch(/^M[\d.]+ [\d.]+L[\d.]+ 12H[\d.]+L[\d.]+ [\d.]+$/)
    const [x0, y0, x1, , x2, x3, y3] = numbers(ULTRACODE_BOLT)
    expect(x0 + x3).toBe(24); expect(y0 + y3).toBe(24); expect(x1 + x2).toBe(24)
    expect(x1).toBeLessThan(x3); expect(x2).toBeGreaterThan(x0)
    // it stays clear of the outline: inside the notches and the side cusps
    expect(y0).toBeGreaterThanOrEqual(6.5); expect(x1).toBeGreaterThanOrEqual(8.5)
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) expect(drawing(brainLevelIcon(level))).not.toBe(html)
    expect(brainLevelIcon("ultra")).toBe(Ultracode)
  })

  it("shows the level's brain in the reasoning picker trigger and next to each level option", () => {
    const selector = readFileSync(join(__dirname, "../../features/agents/components/agent-model-selector.tsx"), "utf8")
    expect(selector).toMatch(/<BrainLevelGlyph level=\{reasoning\.level\}/)
    expect(selector).toMatch(/<BrainLevelGlyph level=\{option\.level\}/)
    expect(selector).not.toMatch(/<Brain\b/)
  })
})
