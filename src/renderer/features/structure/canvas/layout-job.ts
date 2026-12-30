/**
 * What a map or a schema asks of the layouts, as plain data: the same function runs it with the TypeScript layouts on the main
 * thread and with the Rust ones in the worker.
 */
import type { GridOptions, GridSpecNode } from "./grid"
import type { LayoutOptions, LayoutResult, LayoutSpecEdge, LayoutSpecNode } from "./layout"

export interface LayoutJob {
  /** A drawing with its lines; given up for the grid when it would show smaller than `minZoom` in the room. */
  lines?: { nodes: readonly LayoutSpecNode[]; edges: readonly LayoutSpecEdge[]; aspect: number; minZoom?: number }
  grid?: readonly GridSpecNode[]
  room: GridOptions
}
export interface LayoutAnswer { result: LayoutResult; grid: boolean }
export interface LayoutEngines {
  layoutStructure(nodes: readonly LayoutSpecNode[], edges: readonly LayoutSpecEdge[], opts: LayoutOptions): LayoutResult
  layoutGrid(nodes: readonly GridSpecNode[], room: GridOptions): LayoutResult
}

/** The box of a laid-out drawing with its lines and their labels. */
function extentOf(nodes: readonly LayoutSpecNode[], result: LayoutResult): { w: number; h: number } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  const add = (x: number, y: number) => { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
  for (const n of nodes) { const r = result.nodes.get(n.id); if (r) { add(r.x, r.y); add(r.x + r.w, r.y + r.h) } }
  for (const e of result.edges.values()) {
    for (const p of e.points) add(p.x, p.y)
    if (e.label) { add(e.label.x, e.label.y); add(e.label.x + e.label.w, e.label.y + e.label.h) }
  }
  return x0 === Infinity ? { w: 0, h: 0 } : { w: x1 - x0, h: y1 - y0 }
}

export function runLayoutJob(job: LayoutJob, engines: LayoutEngines): LayoutAnswer {
  if (job.lines) {
    const { nodes, edges, aspect, minZoom } = job.lines
    const result = engines.layoutStructure(nodes, edges, { aspect })
    if (minZoom === undefined) return { result, grid: false }
    const box = extentOf(nodes, result)
    if (!(Math.min(job.room.width / Math.max(box.w, 1), job.room.height / Math.max(box.h, 1)) < minZoom)) return { result, grid: false }
  }
  return { result: engines.layoutGrid(job.grid ?? [], job.room), grid: true }
}
