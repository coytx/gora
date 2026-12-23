import { describe, expect, it, vi } from "vitest"

vi.mock("electron", () => ({ app: { getPath: () => "/tmp", isPackaged: false }, safeStorage: {} }))

import { withRunEngine } from "../sub-chat-engine"

/** Answers `db.get` calls in order; a call too many fails the test. */
function database(...answers: unknown[]) {
  const get = vi.fn(() => {
    if (answers.length === 0) throw new Error("unexpected query")
    return answers.shift()
  })
  return { get, db: { get } as never, answer: (...more: unknown[]) => answers.push(...more) }
}

const row = { id: "s", provider: "kimi", model: "k" }

describe("withRunEngine", () => {
  it("does not read the transcript when the latest run agrees with the row", () => {
    const { get, db } = database({ provider: "kimi" })
    expect(withRunEngine(row, db)).toBe(row)
    expect(get).toHaveBeenCalledTimes(1)
  })

  it("reads the model once per transcript revision", () => {
    const { get, db, answer } = database({ provider: "claude-code" }, { revision: 1 }, { model: "opus" })
    expect(withRunEngine(row, db)).toEqual({ id: "s", provider: "claude-code", model: "opus" })
    answer({ provider: "claude-code" }, { revision: 1 })
    expect(withRunEngine(row, db).model).toBe("opus")
    answer({ provider: "claude-code" }, { revision: 2 }, { model: "sonnet" })
    expect(withRunEngine(row, db).model).toBe("sonnet")
    expect(get).toHaveBeenCalledTimes(8)
  })
})
