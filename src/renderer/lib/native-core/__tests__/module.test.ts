/** The checked-in module, loaded the way the window loads it, against the TypeScript it stands in for. */
import { beforeAll, describe, expect, it } from "vitest"
import { TS_LAYOUTS } from "../../../features/structure/canvas/engines"
import { absoluteRects } from "../../../features/structure/canvas/layout"
import { ALL_FIXTURES } from "../../../features/structure/canvas/layout.test.fixtures"
import { runLayoutJob, type LayoutEngines, type LayoutJob } from "../../../features/structure/canvas/layout-job"
import { routeAround } from "../../../features/structure/canvas/route"
import { loadNative, type GoraWeb } from "../load"
import { firstDifference } from "../report"

let web: GoraWeb
beforeAll(async () => { web = (await loadNative())! })

describe("the module in the window", () => {
  it("loads from the bytes carried in the bundle", () => {
    expect(web).not.toBeNull()
  })

  it("lays maps out, with lines and as a grid, exactly as the TypeScript", () => {
    const view = new web.GraphView() as unknown as LayoutEngines
    for (const fx of ALL_FIXTURES()) {
      for (const aspect of [0.6, 1.5, 2.4]) {
        const room = { width: 800 * aspect, height: 700 }
        const jobs: LayoutJob[] = [
          { lines: { nodes: fx.nodes, edges: fx.edges, aspect }, room },
          { lines: { nodes: fx.nodes, edges: fx.edges, aspect, minZoom: 0.6 }, grid: fx.nodes, room },
          { grid: fx.nodes, room },
        ]
        for (const job of jobs) expect(firstDifference(runLayoutJob(job, TS_LAYOUTS), runLayoutJob(job, view)), `${fx.name} ${aspect}`).toBeNull()
      }
    }
    ;(view as unknown as { free(): void }).free()
  })

  it("routes the lines of a hover over given boxes exactly as the TypeScript", () => {
    const view = new web.GraphView()
    for (const fx of ALL_FIXTURES()) {
      const result = TS_LAYOUTS.layoutGrid(fx.nodes, { width: 900, height: 600 })
      const { rects, containers } = absoluteRects(fx.nodes, result)
      const requests = fx.edges.slice(0, 24)
      view.setBoxes(rects, containers)
      for (const apart of [false, true]) {
        const opts = { streetX: 12, streetY: 7, apart }
        expect(firstDifference(routeAround(rects, containers, requests, opts), view.routeAround(requests, opts)), fx.name).toBeNull()
      }
    }
    view.free()
  })
})
