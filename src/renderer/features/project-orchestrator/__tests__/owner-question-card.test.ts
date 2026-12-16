import { describe, expect, it, vi } from "vitest"
vi.mock("../../../lib/trpc", () => ({ trpc: {} }))
const { buildOwnerAnswer } = await import("../owner-question-card")

const item = (question: string) => ({ question, options: [] })

describe("owner question card answer", () => {
  it("sends the one free text of a main-agent question", () => {
    expect(buildOwnerAnswer({ mode: "text", items: [item("Go live?")] }, { "Go live?": "  Yes " })).toEqual({ text: "Yes" })
  })

  it("sends an answer per question text for a question that predates ask_owner", () => {
    expect(buildOwnerAnswer({ mode: "keyed", items: [item("A?"), item("B?")] }, { "A?": "x", "B?": "y" })).toEqual({ answers: { "A?": "x", "B?": "y" } })
  })

  it("sends nothing until every question has an answer", () => {
    expect(buildOwnerAnswer({ mode: "keyed", items: [item("A?"), item("B?")] }, { "A?": "x", "B?": " " })).toBeNull()
  })
})
