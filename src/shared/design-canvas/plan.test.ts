import { describe, expect, it } from "vitest"
import { MAX_PLAN_SCREENS, mergePlan, parsePlan } from "./plan"

const screens = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({
  screen: `screen:web/s${from + i}`, name: `Screen ${from + i}`, seconds5: "What this screen is about at once", action: "Open it",
  blocks: [{ name: "Head", why: "Says where the person is now" }],
}))
const person = (who: string) => ({ who, from: "a search", question: "what is it", fear: "wasting time", back: "fresh data" })
const plan = (list: unknown[]) => ({ promise: "Everything about the market in one place", people: [person("Reader"), person("Trader")], places: ["News"], screens: list })

describe("a plan of many screens", () => {
  it("keeps screens past the sixtieth, also after it is saved and read again", () => {
    const first = mergePlan(plan(screens(0, 60)), null)
    const second = mergePlan({ screens: screens(60, 75) }, first.plan)
    expect(second.problems).toEqual([])
    expect(parsePlan(JSON.stringify(second.plan))?.screens).toHaveLength(75)
  })
  it("says so instead of dropping screens when there are too many", () => {
    const full = mergePlan(plan(screens(0, MAX_PLAN_SCREENS)), null)
    expect(full.problems).toEqual([])
    expect(mergePlan({ screens: screens(MAX_PLAN_SCREENS, MAX_PLAN_SCREENS + 1) }, full.plan).problems.join()).toContain("nothing was saved")
    expect(mergePlan(plan(screens(0, MAX_PLAN_SCREENS + 5)), null).problems.join()).toContain("nothing was saved")
  })
})
