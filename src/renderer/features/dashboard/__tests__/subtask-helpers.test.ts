import { describe, expect, it } from "vitest"
import { moveSubtask, subtaskProgress } from "../subtask-helpers"

describe("subtask checklist helpers", () => {
  it("counts progress and hides an empty checklist", () => {
    expect(subtaskProgress(undefined)).toBeNull()
    expect(subtaskProgress([])).toBeNull()
    expect(subtaskProgress([{ done: 1 }, { done: 0 }, { done: 1 }])).toEqual({ done: 2, total: 3 })
  })

  it("moves an item one step and refuses at the edges", () => {
    expect(moveSubtask(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"])
    expect(moveSubtask(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"])
    expect(moveSubtask(["a", "b", "c"], "a", -1)).toBeNull()
    expect(moveSubtask(["a", "b", "c"], "c", 1)).toBeNull()
    expect(moveSubtask(["a"], "x", 1)).toBeNull()
  })
})
