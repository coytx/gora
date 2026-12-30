import { describe, expect, it, vi } from "vitest"

vi.mock("../../../lib/trpc", () => ({ trpc: {} }))
vi.mock("../atoms", () => ({ pendingUserQuestionsAtom: {} }))
vi.mock("./use-desktop-notifications", () => ({ useDesktopNotifications: () => ({}) }))

import { takeNewQuestions } from "./use-question-notifier"

describe("takeNewQuestions", () => {
  it("announces a question once, however often the list changes", () => {
    const seen = new Set<string>()
    const first = { toolUseId: "a" }
    const second = { toolUseId: "b" }
    expect(takeNewQuestions([first], seen)).toEqual([first])
    expect(takeNewQuestions([first, second], seen)).toEqual([second])
    expect(takeNewQuestions([second], seen)).toEqual([])
  })
})
