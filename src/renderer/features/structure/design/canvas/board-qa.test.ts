import { describe, expect, it } from "vitest"
import type { Board } from "../../../../../shared/design-canvas/model"
import { recordCheck, recordCritic, recordShot } from "../../../../../shared/design-canvas/qa"
import { boardQaLines, qaEmpty } from "./board-qa"

const board = (): Board => ({ header: { id: "b", name: "B", page: "p", x: 0, y: 0 }, nodes: [{ id: "b", type: "FRAME", name: "B", w: 390, h: 844 }] } as unknown as Board)
const states = (b: Board) => Object.fromEntries(boardQaLines(b).map((l) => [l.id, l.count === undefined ? l.state : `${l.state}:${l.count}`]))

describe("the checks of a board, for the owner", () => {
  it("nothing recorded: every line is missing and the panel may say so in one line", () => {
    expect(states(board())).toEqual({ check: "none", light: "none", dark: "none" })
    expect(qaEmpty(boardQaLines(board()))).toBe(true)
  })

  it("says what each record found, with its count", () => {
    let b = recordCheck(board(), { errors: 0, warns: 2, measured: true }, 1)
    b = recordShot(b, "light", 1, 1)
    b = recordCritic(b, { blockers: 1, majors: 3, summary: "x" }, 1)
    expect(states(b)).toEqual({ check: "warn:2", light: "ok", dark: "none", critic: "bad:1" })
    expect(states(recordCheck(board(), { errors: 3, warns: 0, measured: true }, 1)).check).toBe("bad:3")
    expect(states(recordCheck(board(), { errors: 0, warns: 0, measured: true }, 1)).check).toBe("ok")
    // a check that could not lay the board out does not count
    expect(states(recordCheck(board(), { errors: 0, warns: 0, measured: false }, 1)).check).toBe("none")
  })

  it("an edit after the record makes it stale", () => {
    let b = recordCheck(board(), { errors: 0, warns: 0, measured: true }, 1)
    b = recordShot(recordShot(b, "light", 1, 1), "dark", 1, 1)
    b = recordCritic(b, { blockers: 0, majors: 0, summary: "" }, 1)
    expect(states(b)).toEqual({ check: "ok", light: "ok", dark: "ok", critic: "ok" })
    const edited: Board = { ...b, nodes: [{ ...b.nodes[0]!, w: 400 }] }
    expect(states(edited)).toEqual({ check: "stale", light: "stale", dark: "stale", critic: "stale" })
  })
})
