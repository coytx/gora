import { describe, expect, it } from "vitest"
import { isPurgeConfirmed, purgeBlockKey, summarizePurgeJob } from "../../../../renderer/features/project-orchestrator/purge-model"

describe("purge dialog model", () => {
  it("is confirmed by the number of projects or the word «удалить»", () => {
    expect(isPurgeConfirmed("3", 3)).toBe(true)
    expect(isPurgeConfirmed(" Удалить ", 3)).toBe(true)
    expect(isPurgeConfirmed("delete", 1)).toBe(true)
  })
  it("is not confirmed by a wrong number, an empty field or nothing to delete", () => {
    expect(isPurgeConfirmed("2", 3)).toBe(false)
    expect(isPurgeConfirmed("", 3)).toBe(false)
    expect(isPurgeConfirmed("0", 0)).toBe(false)
    expect(isPurgeConfirmed("удалить", 0)).toBe(false)
  })
  it("names the reason of a block and counts a finished job", () => {
    expect(purgeBlockKey("busy")).toBe("macDock.projects.purge.busy")
    expect(purgeBlockKey("holds_protected")).toBe(purgeBlockKey("protected"))
    expect(summarizePurgeJob({ id: "j", finishedAt: 1, items: [{ id: "a", name: "A", status: "done" }, { id: "b", name: "B", status: "failed" }] })).toEqual({ done: 1, failed: ["B"] })
  })
})
