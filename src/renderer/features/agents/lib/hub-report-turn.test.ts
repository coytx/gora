import { describe, expect, it } from "vitest"
import { HUB_NOTICE_PREFIX } from "../../../../shared/agent-origin"
import { isHubReportTurn } from "./hub-report-turn"

const user = (text: string) => ({ role: "user", parts: [{ type: "text", text }] })
const answer = { role: "assistant", parts: [{ type: "text", text: "Готово" }] }

describe("isHubReportTurn", () => {
  it("knows a report by the message it answers, not by an older one", () => {
    expect(isHubReportTurn([user("привет"), answer, user(`${HUB_NOTICE_PREFIX}\nx`), answer])).toBe(true)
    expect(isHubReportTurn([user(`${HUB_NOTICE_PREFIX}\nx`), answer, user("привет"), answer])).toBe(false)
    expect(isHubReportTurn([])).toBe(false)
  })
})
