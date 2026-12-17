import { describe, expect, it } from "vitest"
import { checkBoard } from "./check"
import { expandScene, type ExpandCtx } from "./compact"
import { lintBoard } from "./lint"
import { emptyDocument } from "./model"
import { makeCompHook } from "./kit"
import { kitShowcaseBoards } from "./kit/showcase"
import { CANVAS_CRAFT_RULES, CANVAS_PROCESS, CANVAS_SKILL, CANVAS_SKILL_EXAMPLE } from "./skill"

const ctxFor = (): ExpandCtx => {
  const used = new Set<string>()
  let n = 0
  return { newId: (p) => { let id: string; do { id = `${p}${++n}` } while (used.has(id)); used.add(id); return id }, claimId: (id) => { used.add(id); return id }, comp: makeCompHook({ find: () => null }) } as ExpandCtx
}

describe("the skill canvas-design", () => {
  it("keeps the process in the required order and fits the budget (about 1.5-1.8k tokens, 4 chars a token)", () => {
    const heads = [/^Users, jobs/, /^Information architecture/, /^ONE key screen/, /^shot it/, /^The remaining screens/, /^States/, /^Finish/]
    expect(CANVAS_PROCESS).toHaveLength(heads.length)
    heads.forEach((re, i) => expect(CANVAS_PROCESS[i], String(i)).toMatch(re))
    expect(CANVAS_SKILL.length).toBeGreaterThan(4500)
    expect(CANVAS_SKILL.length).toBeLessThan(7600)
    for (const word of ["44", "thumb", "lorem", "size words", "tab bar", "Sheet", "both themes", "FAB"]) expect(CANVAS_SKILL.toLowerCase(), word).toContain(word.toLowerCase())
    expect(CANVAS_CRAFT_RULES.length).toBeGreaterThanOrEqual(8)
  })
  it("the worked example expands cleanly and passes the check and the lint with no error", () => {
    const r = expandScene(CANVAS_SKILL_EXAMPLE, ctxFor())
    expect(r.errors).toEqual([])
    expect(r.warnings.filter((w) => !/not drawn yet/.test(w.message))).toEqual([])
    const root = r.nodes[0]!
    const board = { header: { id: root.id, name: "Чаты", page: "screens", x: 0, y: 0 }, nodes: r.nodes }
    const doc = emptyDocument()
    doc.boards.push(board as never)
    expect(checkBoard({ board: board as never, doc }).filter((i) => i.severity === "error")).toEqual([])
    expect(lintBoard({ board: board as never }).filter((i) => i.severity === "error")).toEqual([])
  })
  it("what the kit makes passes the size-word scales (no off-scale warning from kit output)", () => {
    for (const b of kitShowcaseBoards()) {
      const off = lintBoard({ board: b }).filter((i) => i.rule === "off-scale" && /radius|font size/.test(i.message))
      expect(off, b.header.id).toEqual([])
    }
  })
})
