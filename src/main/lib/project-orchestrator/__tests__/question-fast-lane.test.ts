import { describe, expect, it } from "vitest"
import { buildFastLanePrompt, FAST_LANE_SYSTEM, parseFastLaneReply } from "../question-fast-lane"
import { defaultSteerDelivery } from "../steering"

describe("fast lane reply", () => {
  it("reads an answer", () => {
    expect(parseFastLaneReply('{"decision":"answer","answer":"vitest","rationale":"in the repo"}')).toEqual({ answer: "vitest", rationale: "in the repo" })
    expect(parseFastLaneReply('Sure:\n{"decision":"answer","answer":" 1 "}')).toEqual({ answer: "1", rationale: "fast lane" })
  })
  it("treats escalation, doubt and garbage as no answer", () => {
    expect(parseFastLaneReply('{"decision":"escalate"}')).toBeNull()
    expect(parseFastLaneReply('{"decision":"answer","answer":""}')).toBeNull()
    expect(parseFastLaneReply("I think vitest")).toBeNull()
    expect(parseFastLaneReply("{not json}")).toBeNull()
  })
  it("puts the question, options and the agent's default in the prompt", () => {
    const prompt = buildFastLanePrompt({ taskTitle: "T", questions: [{ question: "Which runner?", options: [{ label: "vitest" }, { label: "jest", description: "slow" }] }], defaultAnswer: "vitest" })
    expect(prompt).toContain("Which runner?")
    expect(prompt).toContain("vitest | jest (slow)")
    expect(prompt).toContain("safe default: vitest")
  })
})

describe("fast lane standing rule", () => {
  it("answers a scope extension to a test the agent's own change broke as a normal, reversible choice", () => {
    expect(FAST_LANE_SYSTEM).toMatch(/test, fixture or doc outside the task's scope that fails only because of the agent's own change/)
    expect(FAST_LANE_SYSTEM).toMatch(/extend the scope to such a file is normal: answer yes at once/)
    expect(FAST_LANE_SYSTEM).toMatch(/Out of scope/)
  })
  it("still escalates money, deleting real data and publishing", () => {
    expect(FAST_LANE_SYSTEM).toMatch(/Escalate \(do not answer\) when it needs the owner's preference, spends money, deletes real data, publishes/)
  })
})

describe("steering default", () => {
  it("queues a correction for the turn boundary instead of interrupting", () => {
    expect(defaultSteerDelivery("t1", () => [])).toBe("after_turn")
  })
  it("interrupts only when the turn is parked on an open question", () => {
    expect(defaultSteerDelivery("t1", () => [{ id: "q" }])).toBe("interrupt")
  })
})
