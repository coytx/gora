import { describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/trpc", () => ({ trpc: {} }))
vi.mock("../../../lib/i18n", () => ({ useT: () => (key: string) => key }))
import { moveProject } from "../sidebar-order"

describe("moveProject", () => {
  it("puts the dragged project before or after the target and keeps the ids that are not shown at the end", () => {
    expect(moveProject(["a", "b", "c", "d"], "d", "b", false)).toEqual(["a", "d", "b", "c"])
    expect(moveProject(["a", "b", "c", "d"], "a", "c", true)).toEqual(["b", "c", "a", "d"])
    expect(moveProject(["a", "b", "c"], "a", "b", true, ["x", "b", "y"])).toEqual(["b", "a", "c", "x", "y"])
  })
  it("leaves the order alone when the drop is on itself or on something not shown", () => {
    expect(moveProject(["a", "b"], "a", "a", true)).toEqual(["a", "b"])
    expect(moveProject(["a", "b"], "a", "zzz", false)).toEqual(["a", "b"])
  })
})
