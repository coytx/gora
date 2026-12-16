import { describe, expect, it } from "vitest"
import { buildOwnerQuestionBrief, ownerQuestionLine } from "../owner-question"

const row = { id: "q1", source: "ask_user", createdAt: 1, defaultAnswer: null }

describe("owner question brief", () => {
  it("uses the main agent's one question and its options when it put the question to the owner", () => {
    const brief = buildOwnerQuestionBrief({ ...row, questionsJson: JSON.stringify([{ question: "agent wall of text" }]), ownerQuestionJson: JSON.stringify({ question: "Go live?", whyBlocking: "money", options: ["Yes", "No"] }) })
    expect(brief).toMatchObject({ mode: "text", whyBlocking: "money", items: [{ question: "Go live?", options: [{ label: "Yes" }, { label: "No" }] }] })
  })

  it("falls back to the agent's own questions for a row that predates ask_owner", () => {
    const brief = buildOwnerQuestionBrief({ ...row, questionsJson: JSON.stringify([{ question: "Testnet or mainnet?", options: [{ label: "testnet", description: "safe" }] }]), ownerQuestionJson: null })
    expect(brief).toMatchObject({ mode: "keyed", items: [{ question: "Testnet or mainnet?", options: [{ label: "testnet", description: "safe" }] }] })
    expect(ownerQuestionLine(brief!, 8)).toBe("Testnet…")
  })

  it("is null when there is nothing to ask", () => {
    expect(buildOwnerQuestionBrief({ ...row, questionsJson: "[]", ownerQuestionJson: null })).toBeNull()
    expect(buildOwnerQuestionBrief({ ...row, questionsJson: "not json", ownerQuestionJson: null })).toBeNull()
  })
})
