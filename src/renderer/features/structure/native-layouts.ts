/**
 * The layouts that stay on the main thread, behind the switch: the routes of a hover (a pointer is waiting), the flow of a request
 * and the swimlanes of a process (cheaper here than the way to a worker). The TypeScript answers while the module is not loaded.
 */
import { breakNative, nativeNow, type GoraWeb } from "../../lib/native-core/load"
import { nativeMode } from "../../lib/native-core/mode"
import { firstDifference, reportShadow, timed } from "../../lib/native-core/report"
import type { FlowStepView, SeqItem } from "../../../shared/structure"
import type { Pt, Rect } from "./canvas/layout"
import { routeAround, type RouteOptions, type RouteRequest } from "./canvas/route"
import { layoutFlow, type FlowLayout, type LayoutFlowOptions, type Tr } from "./flow-layout"
import { layoutSequence, type SeqActor, type SeqLayout } from "./sequence-layout"

type View = InstanceType<GoraWeb["GraphView"]>
/** One handle per use, so that a hover does not send the flow's steps again; and what it holds now. */
interface Held { view: View; holds: unknown[] }
const views = new Map<string, Held>()

function held(web: GoraWeb, use: string, holds: unknown[], fill: (view: View) => void): View {
  let it = views.get(use)
  if (!it) views.set(use, (it = { view: new web.GraphView(), holds: [] }))
  if (it.holds.length !== holds.length || holds.some((h, i) => h !== it.holds[i])) {
    it.holds = []
    fill(it.view)
    it.holds = holds
  }
  return it.view
}

function behind<T>(op: string, ts: () => T, wasm: (web: GoraWeb) => T): T {
  const mode = nativeMode()
  const web = mode === "off" ? null : nativeNow()
  if (!web) return ts()
  if (mode === "on") {
    try {
      return wasm(web)
    } catch (error) {
      views.clear()
      breakNative(op, error)
      return ts()
    }
  }
  const mine = timed(ts)
  try {
    const theirs = timed(() => wasm(web))
    reportShadow(op, mine.ms, theirs.ms, firstDifference(mine.value, theirs.value))
  } catch (error) {
    views.clear()
    breakNative(op, error)
  }
  return mine.value
}

export function routeLines(rects: ReadonlyMap<string, Rect>, containers: ReadonlySet<string>, requests: readonly RouteRequest[], opts: RouteOptions): Map<string, Pt[]> {
  return behind("routeAround", () => routeAround(rects, containers, requests, opts), (web) => held(web, "route", [rects, containers], (v) => v.setBoxes(rects, containers)).routeAround(requests, opts))
}

export function flowLayout(steps: FlowStepView[], t: Tr, opts: LayoutFlowOptions): FlowLayout {
  return behind("layoutFlow", () => layoutFlow(steps, t, opts), (web) => held(web, "flow", [steps, t], (v) => v.setFlow(steps, t)).layoutFlow<FlowLayout>(opts))
}

export function sequenceLayout(actors: SeqActor[], items: SeqItem[], width: number): SeqLayout {
  return behind("layoutSequence", () => layoutSequence(actors, items, width), (web) => held(web, "sequence", [actors, items], (v) => v.setSequence(actors, items)).layoutSequence<SeqLayout>(width))
}
