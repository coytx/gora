import { describe, expect, it } from "vitest"
import { buildLanes, NO_PROJECT_LANE, type LaneCard } from "../group-by-project"

const at = (days: number) => new Date(Date.UTC(2026, 10, 26) - days * 86_400_000)
let n = 0
function card(project: string | null, status: LaneCard["status"], ageDays: number, extra: Partial<LaneCard> = {}): LaneCard {
  return { id: `c${++n}`, status, project: project ? { id: project } : null, projectName: project ? project.toUpperCase() : null, updatedAt: at(ageDays), createdAt: at(ageDays + 1), ...extra }
}

describe("buildLanes", () => {
  it("makes one lane per project that has cards, with the statuses aligned and counted", () => {
    const lanes = buildLanes([card("a", "done", 3), card("a", "in-progress", 1), card("a", "draft", 2), card("b", "needs-input", 1)])
    expect(lanes.map((lane) => lane.key).sort()).toEqual(["a", "b"])
    const a = lanes.find((lane) => lane.key === "a")!
    expect(a.counts).toEqual({ draft: 1, "in-progress": 1, "needs-input": 0, unfinished: 0, done: 1 })
    expect(a.total).toBe(3)
    expect(Object.keys(a.cards)).toEqual(["draft", "in-progress", "needs-input", "unfinished", "done"])
    expect(a.name).toBe("A")
    expect(buildLanes([])).toEqual([])
  })

  it("puts lanes with work or a waiting question first, then open lanes, then done lanes, each by last activity", () => {
    const lanes = buildLanes([
      card("done-new", "done", 1),
      card("open-old", "draft", 20),
      card("open-new", "draft", 2),
      card("working-old", "in-progress", 30),
      card("waiting-new", "needs-input", 1),
      card("done-old", "done", 40),
    ])
    expect(lanes.map((lane) => lane.key)).toEqual(["waiting-new", "working-old", "open-new", "open-old", "done-new", "done-old"])
  })

  it("folds a lane whose cards are all done, not one with a draft or running card", () => {
    const lanes = buildLanes([card("x", "done", 1), card("x", "done", 2), card("y", "done", 1), card("y", "draft", 1), card("z", "done", 1), card("z", "in-progress", 1)])
    expect(Object.fromEntries(lanes.map((lane) => [lane.key, lane.folded]))).toEqual({ x: true, y: false, z: false })
    expect(lanes.find((lane) => lane.key === "x")!.counts.done).toBe(2)
  })

  it("keeps «Без проекта» last, even when it is busy", () => {
    const lanes = buildLanes([card(null, "in-progress", 0), card("a", "done", 5), card("b", "draft", 9)])
    expect(lanes.map((lane) => lane.key)).toEqual(["b", "a", NO_PROJECT_LANE])
    expect(lanes[2]!.projectId).toBeNull()
    expect(lanes[2]!.name).toBeNull()
  })

  it("sorts the cards of a column pinned first, then newest", () => {
    const old = card("a", "done", 9)
    const fresh = card("a", "done", 1)
    const pinned = card("a", "done", 20, { isPinned: true })
    const [lane] = buildLanes([old, fresh, pinned])
    expect(lane!.cards.done.map((c) => c.id)).toEqual([pinned.id, fresh.id, old.id])
  })

  it("scales to many projects", () => {
    const cards = Array.from({ length: 48 }, (_, i) => card(`p${i}`, i % 3 === 0 ? "in-progress" : "done", i))
    const lanes = buildLanes(cards)
    expect(lanes).toHaveLength(48)
    expect(lanes.slice(0, 16).every((lane) => lane.active)).toBe(true)
    expect(lanes.slice(16).every((lane) => lane.folded)).toBe(true)
  })
})
