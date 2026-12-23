import { describe, expect, it } from "vitest"
import { isLargeQuery, LARGE_QUERY_INPUT_CHARS } from "../server-transport-paths"

describe("a query whose input does not fit a URL", () => {
  it("is told apart by the size of its input; mutations and small queries are not", () => {
    const known = Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`.gora/design/canvas/pages/screens/board-${i}.jsonl`, `1797901056427-${i}`]))
    expect(isLargeQuery({ type: "query", input: { projectId: "p", known } })).toBe(true)
    expect(isLargeQuery({ type: "query", input: { projectId: "p" } })).toBe(false)
    expect(isLargeQuery({ type: "query", input: undefined })).toBe(false)
    expect(isLargeQuery({ type: "mutation", input: { text: "x".repeat(LARGE_QUERY_INPUT_CHARS * 2) } })).toBe(false)
    const loop: Record<string, unknown> = {}; loop.self = loop
    expect(isLargeQuery({ type: "query", input: loop })).toBe(false)
  })
})
