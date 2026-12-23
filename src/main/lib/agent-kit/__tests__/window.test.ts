import { describe, expect, it } from "vitest"
import type { KvSqlite } from "../../db/kv"
import { COMMON_WINDOW, hostedWindow, rememberLimit, setOwnerWindow, windowByName, WORKING_WINDOW } from "../window"
import { unfinishedReason } from "../unfinished"

const store = (): KvSqlite => {
  const rows = new Map<string, string>()
  return { prepare: (sql) => ({
    get: (key) => { const value = rows.get(String(key)); return value === undefined ? undefined : { value } },
    all: () => [],
    run: (key, value) => { if (sql.startsWith("DELETE")) rows.delete(String(key)); else rows.set(String(key), String(value)); return {} },
  }) }
}

describe("the window of a hosted model", () => {
  it("is known by the family of the model, whatever a router adds to its name", () => {
    for (const id of ["deepseek-v4.1-flash-1017-preview", "deepseek/deepseek-v4-pro", "glm-5.4-preview", "z-ai/glm-5.3"]) expect(windowByName(id), id).toBe(1_000_000)
    for (const id of ["some-model", "glm-4.6", "llama-4"]) expect(windowByName(id), id).toBeNull()
  })
  it("the owner's number, then the endpoint's, then the name, then a common size; a turn is condensed earlier than a million", () => {
    const db = store()
    expect(hostedWindow("p", "nobody/knows", null, db)).toEqual({ size: COMMON_WINDOW, working: COMMON_WINDOW })
    expect(hostedWindow("p", "deepseek-v4.1-flash", null, db)).toEqual({ size: 1_000_000, working: WORKING_WINDOW })
    expect(hostedWindow("p", "deepseek-v4.1-flash", 64_000, db).size).toBe(64_000)
    setOwnerWindow("p", 1_000_000, db)
    expect(hostedWindow("p", "nobody/knows", 64_000, db)).toEqual({ size: 1_000_000, working: 1_000_000 })
    setOwnerWindow("p", null, db)
    expect(hostedWindow("p", "nobody/knows", null, db).size).toBe(COMMON_WINDOW)
  })
  it("what a request was refused at stands over every guess, in Gora's own measure", () => {
    const db = store()
    // the endpoint counted twice what Gora did
    expect(rememberLimit("p", "m", { limit: 128_000, prompt: 200_000, estimated: 100_000 }, 200_000, db)).toBe(64_000)
    expect(hostedWindow("p", "m", null, db)).toEqual({ size: 64_000, working: 64_000 })
    // a refusal without numbers: a good part less than what was sent
    expect(rememberLimit("p", "x", { estimated: 100_000 }, 400_000, db)).toBe(60_000)
  })
})

describe("a turn that ended although the work did not", () => {
  it("is a cut answer, or a stop right after the conversation was condensed", () => {
    expect(unfinishedReason({ finishReason: "length", sinceCompaction: null })).toBe("cut")
    expect(unfinishedReason({ finishReason: "stop", sinceCompaction: 1 })).toBe("condensed")
    expect(unfinishedReason({ finishReason: "stop", sinceCompaction: 9 })).toBeNull()
    expect(unfinishedReason({ finishReason: "stop", sinceCompaction: null })).toBeNull()
    expect(unfinishedReason({ finishReason: "stop", sinceCompaction: 1, listDone: true })).toBeNull()
    // out of steps: the chat offers «Продолжить»
    expect(unfinishedReason({ finishReason: "tool-calls", sinceCompaction: 0 })).toBeNull()
    expect(unfinishedReason(null)).toBeNull()
  })
})
