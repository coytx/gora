import { describe, expect, it } from "vitest"
import { exclusive } from "../canvas-tool-run"

describe("one canvas call at a time", () => {
  it("keeps the order, also after a call that failed", async () => {
    const seen: string[] = []
    const a = exclusive("/a", async () => { await new Promise((r) => setTimeout(r, 20)); seen.push("a"); throw new Error("x") }).catch(() => undefined)
    const b = exclusive("/a", async () => { seen.push("b") })
    await Promise.all([a, b])
    expect(seen).toEqual(["a", "b"])
  })
  it("a call that never ends does not hold the ones behind it for ever", async () => {
    void exclusive("/b", () => new Promise(() => undefined), 30)
    await expect(exclusive("/b", async () => "ok", 30)).resolves.toBe("ok")
  })
})
