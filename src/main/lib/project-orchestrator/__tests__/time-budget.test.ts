import { describe, expect, it } from "vitest"
import { BUDGET_NUDGE_AFTER_MS, BUDGET_NUDGE_MESSAGE, briefLint, budgetNudgeDue, isSmallScope } from "../time-budget"

const NOW = 1_800_000_000_000
const files = ["src/a.ts", "src/b.ts"]

describe("small scope", () => {
  it("is one to five concrete files", () => {
    expect(isSmallScope(files)).toBe(true)
    expect(isSmallScope(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"])).toBe(true)
    expect(isSmallScope(["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"])).toBe(false)
    expect(isSmallScope([])).toBe(false)
    expect(isSmallScope(["src/"])).toBe(false)
    expect(isSmallScope(["src/**/*.ts"])).toBe(false)
    expect(isSmallScope(["src/lib"])).toBe(false)
  })
})

describe("the 30 minute budget nudge", () => {
  const task = (over = {}) => ({ status: "running", scopePaths: files, startedAt: NOW - BUDGET_NUDGE_AFTER_MS, ...over })

  it("fires once for a running small task after 30 minutes", () => {
    expect(budgetNudgeDue(task(), NOW, false)).toBe(true)
    expect(budgetNudgeDue(task(), NOW, true)).toBe(false)
    expect(budgetNudgeDue(task({ startedAt: NOW - BUDGET_NUDGE_AFTER_MS + 1000 }), NOW, false)).toBe(false)
  })

  it("leaves large scopes, parked and unstarted tasks alone", () => {
    expect(budgetNudgeDue(task({ scopePaths: ["src/"] }), NOW, false)).toBe(false)
    expect(budgetNudgeDue(task({ status: "needs_input" }), NOW, false)).toBe(false)
    expect(budgetNudgeDue(task({ startedAt: null }), NOW, false)).toBe(false)
  })

  it("asks for a short status and the final gate once", () => {
    expect(BUDGET_NUDGE_MESSAGE).toMatch(/two-line status/)
    expect(BUDGET_NUDGE_MESSAGE).toMatch(/only verification/)
  })
})

describe("brief lint", () => {
  it("warns when a small scope asks for e2e, docker or screenshots at two widths", () => {
    for (const objective of ["Change the copy; run the e2e suite", "Fix the label and add Playwright checks", "Edit text, then docker build and test", "Update labels, screenshots at two widths"]) {
      expect(briefLint({ scopePaths: files, objective }), objective).toMatch(/^Lint: /)
    }
    expect(briefLint({ scopePaths: files, objective: "x", successCriteria: ["full test suite passes"] })).toMatch(/full test suite/)
  })

  it("is quiet for unit tests only, and for a large scope", () => {
    expect(briefLint({ scopePaths: files, objective: "Change the copy; unit tests and typecheck pass" })).toBeNull()
    expect(briefLint({ scopePaths: ["src/"], objective: "Run the e2e suite" })).toBeNull()
  })
})
