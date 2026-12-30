import { afterEach, describe, expect, it, vi } from "vitest"
import { firstDifference, nativeStats, reportShadow, resetNativeStats } from "../report"

afterEach(() => { resetNativeStats(); vi.restoreAllMocks() })

describe("shadow reports", () => {
  it("names the first difference; key order, Map order and undefined keys do not count", () => {
    expect(firstDifference({ a: 1, b: undefined, m: new Map([["x", 1], ["y", 2]]) }, { m: new Map([["y", 2], ["x", 1]]), a: 1 })).toBeNull()
    expect(firstDifference({ m: new Map([["x", { w: 1 }]]) }, { m: new Map([["x", { w: 2 }]]) })).toBe("$.m[x].w: ts 1, wasm 2")
    expect(firstDifference([1, 2], [1])).toBe("$.length: ts 2, wasm 1")
    expect(firstDifference({ a: 1 }, { a: 1, b: 0 })).toBe("$.b: ts undefined, wasm 0")
  })

  it("adds up the times and warns of a difference, not of an equal pair", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {})
    reportShadow("layoutGrid", 2, 1, null)
    reportShadow("layoutGrid", 3, 1, "$.x: ts 1, wasm 2")
    expect(nativeStats().get("layoutGrid")).toEqual({ runs: 2, differs: 1, failures: 0, tsMs: 5, wasmMs: 2 })
    expect(debug).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
