import { describe, expect, it } from "vitest"
import { readContextReport } from "../context-report"

describe("readContextReport", () => {
  it("is null for an SDK without getContextUsage", async () => {
    expect(await readContextReport({})).toBeNull()
    expect(await readContextReport(null)).toBeNull()
  })
  it("normalises the SDK's answer", async () => {
    const query = { getContextUsage: async () => ({ categories: [{ name: "Messages", tokens: 12 }], maxTokens: 200000 }) }
    expect(await readContextReport(query)).toMatchObject({ rows: { messages: 12 }, window: 200000 })
  })
  it("gives up on a call that hangs or throws", async () => {
    expect(await readContextReport({ getContextUsage: () => new Promise(() => {}) }, 20)).toBeNull()
    expect(await readContextReport({ getContextUsage: async () => { throw new Error("closed") } })).toBeNull()
  })
})
