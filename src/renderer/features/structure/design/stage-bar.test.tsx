import { describe, expect, it } from "vitest"
import type { DesignOverview } from "../../../../shared/design-findings"
import { stageBarModel, type StageStatus } from "./stage-bar"

const screen = (key: string, built: boolean) => ({ key, name: key, route: "/", app: "web", built, states: [], actions: { total: 0, bound: 0 }, blocking: 0, warnings: 0 })
const overview = (built: number, total: number) => ({ screens: Array.from({ length: total }, (_, i) => screen(`s${i}`, i < built)) }) as unknown as DesignOverview
const st = (over: Partial<StageStatus> = {}): StageStatus => ({ status: "proposed", changedSinceApproval: false, files: 2, ...over })
const stages = (brand: Partial<StageStatus> = {}, ux: Partial<StageStatus> = {}) => ({ brand: st(brand), ux: st(ux) })

describe("stageBarModel", () => {
  it("maps each stage to a state", () => {
    expect(stageBarModel(stages({ status: "approved" }, {}), overview(0, 0)).map((s) => s.state)).toEqual(["done", "review", "todo"])
    expect(stageBarModel(stages({ files: 0 }, { status: "approved", changedSinceApproval: true }), overview(0, 0)).map((s) => s.state)).toEqual(["todo", "changed", "todo"])
  })

  it("with the pipeline the layout step counts accepted screens, not screens with code", () => {
    expect(stageBarModel(stages(), overview(9, 12), { accepted: 4, total: 12 })[2]).toEqual({ id: "layout", state: "progress", progress: { built: 4, total: 12 } })
    expect(stageBarModel(stages(), overview(9, 12), { accepted: 12, total: 12 })[2]!.state).toBe("done")
    expect(stageBarModel(stages(), overview(0, 0), { accepted: 0, total: 0 })[2]).toEqual({ id: "layout", state: "todo" })
  })

  it("layout is progress built/total, done when all are built", () => {
    expect(stageBarModel(stages(), overview(4, 12))[2]).toEqual({ id: "layout", state: "progress", progress: { built: 4, total: 12 } })
    expect(stageBarModel(stages(), overview(3, 3))[2]!.state).toBe("done")
    expect(stageBarModel(stages(), overview(0, 0))[2]).toEqual({ id: "layout", state: "todo" })
  })
})
