import { beforeEach, describe, expect, it } from "vitest"
import { ownDefectNudge, resetOwnDefectNudge } from "../report-nudge"

describe("completed report with own defects in nextSteps", () => {
  beforeEach(() => resetOwnDefectNudge())

  it("nudges once for defects named without a reason, then lets the report through", () => {
    const steps = ["Hint markers overlap card text", "Buttons overlap at 320 px", "Paid e2e specs are red (6/14)"]
    const first = ownDefectNudge("t1", steps) as any
    expect(first.ok).toBe(false)
    expect(first.error).toMatch(/fixed before you report completed/)
    expect(ownDefectNudge("t1", steps)).toBeNull()
  })

  it("catches Russian wording and is per task", () => {
    expect(ownDefectNudge("t2", ["Кнопки перекрывают текст"])).not.toBeNull()
    expect(ownDefectNudge("t3", ["Форма не работает на 320"])).not.toBeNull()
  })

  it("leaves items alone that say why they are not the task's own, and plain next steps", () => {
    expect(ownDefectNudge("t4", ["Billing e2e fails: out of scope, belongs to the payments task"])).toBeNull()
    expect(ownDefectNudge("t5", ["Translate the new strings", "Ask the owner for the key"])).toBeNull()
    expect(ownDefectNudge("t6", undefined)).toBeNull()
  })
})
