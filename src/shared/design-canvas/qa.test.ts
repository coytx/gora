import { describe, expect, it } from "vitest"
import { parseBoard, serializeBoard } from "./format"
import type { Board, CanvasNode } from "./model"
import { qaRev, recordCheck, recordCritic, recordShot, reviewGate } from "./qa"

const board = (): Board => ({ header: { id: "r", name: "r", page: "p", x: 0, y: 0 }, nodes: [{ id: "r", type: "FRAME", name: "r", w: 390, h: 844 } as CanvasNode, { id: "t", type: "TEXT", name: "t", p: "r", characters: "hi" } as CanvasNode] })
const ready = (b: Board): Board => recordShot(recordShot(recordCheck(b, { errors: 0, warns: 3, measured: true }, 1), "light", 2, 2), "dark", 2, 3)

describe("qa record", () => {
  it("the rev follows the nodes only, not the header, the position or the record", () => {
    const b = board()
    expect(qaRev({ ...b, header: { ...b.header, x: 500, status: "review" } })).toBe(qaRev(b))
    expect(qaRev(ready(b))).toBe(qaRev(b))
    expect(qaRev({ ...b, nodes: [b.nodes[0]!, { ...b.nodes[1]!, characters: "ho" }] })).not.toBe(qaRev(b))
  })
  it("the gate opens with a clean measured check and both pictures at this rev, and closes on any edit", () => {
    const b = board()
    expect(reviewGate(b).ok).toBe(false)
    expect(reviewGate(ready(b))).toEqual({ ok: true, reasons: [] })
    const edited = { ...ready(b), nodes: [b.nodes[0]!, { ...b.nodes[1]!, characters: "ho" }] }
    expect(reviewGate(edited).reasons.length).toBe(3)
  })
  it("errors, an unmeasured check, a missing theme and a critic blocker each close it", () => {
    const b = board()
    expect(reviewGate(recordShot(recordShot(recordCheck(b, { errors: 2, warns: 0, measured: true }, 1), "light", 2, 1), "dark", 2, 1)).reasons[0]).toMatch(/2 errors/)
    expect(reviewGate(recordShot(recordShot(recordCheck(b, { errors: 0, warns: 0, measured: false }, 1), "light", 2, 1), "dark", 2, 1)).reasons[0]).toMatch(/no browser/)
    expect(reviewGate(recordShot(recordCheck(b, { errors: 0, warns: 0, measured: true }, 1), "light", 2, 1)).reasons).toEqual([expect.stringMatching(/dark/)])
    expect(reviewGate(recordCritic(ready(b), { blockers: 1, majors: 0, summary: "cut off" }, 4)).reasons[0]).toMatch(/blocker/)
    expect(reviewGate(recordCritic(ready(b), { blockers: 0, majors: 3, summary: "meh" }, 4)).ok).toBe(true)
  })
  it("the record survives the board file and does not change the nodes", () => {
    const b = ready(board())
    const back = parseBoard(serializeBoard(b))
    expect(back.ok).toBe(true)
    expect(back.board!.header.qa).toEqual(b.header.qa)
    expect(reviewGate(back.board!).ok).toBe(true)
  })
})
