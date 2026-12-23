import { beforeEach, describe, expect, it, vi } from "vitest"

const kv = new Map<string, unknown>()
vi.mock("../../db/kv", () => ({ getJson: (key: string) => kv.get(key) ?? null, setJson: (key: string, value: unknown) => void kv.set(key, value) }))

import { firstTelling } from "../apply-state"

const HOUR = 3_600_000
beforeEach(() => kv.clear())

describe("a line for the main chat is said once", () => {
  it("never repeats the same line, however late it is asked again", () => {
    expect(firstTelling("unfinished:chat:a", 0)).toBe(true)
    for (let i = 1; i < 60; i++) expect(firstTelling("unfinished:chat:a", i * HOUR)).toBe(false)
  })
  it("does not repeat it for every small change of the work, but does after half a day", () => {
    expect(firstTelling("wait:chat:a", 0)).toBe(true)
    expect(firstTelling("wait:chat:b", HOUR)).toBe(false)
    expect(firstTelling("wait:chat:c", 13 * HOUR)).toBe(true)
  })
  it("tells other chats, other reasons and each failure apart", () => {
    expect(firstTelling("wait:one:a", 0)).toBe(true)
    expect(firstTelling("wait:two:a", 0)).toBe(true)
    expect(firstTelling("made-up:one:a", 0)).toBe(true)
    expect(firstTelling("failed:one:a:false", 0)).toBe(true)
    expect(firstTelling("failed:one:a:true", 1)).toBe(true)
    expect(firstTelling("done:one:a", 0)).toBe(true)
    expect(firstTelling("done:one:b", 1)).toBe(true)
  })
})
