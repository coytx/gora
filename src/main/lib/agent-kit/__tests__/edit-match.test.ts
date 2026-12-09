import { describe, expect, it } from "vitest"
import { applyEdit, closestText, findMatches, structuredPatch } from "../edit-match"

const code = ["function add(a, b) {", "  const sum = a + b", "  return sum", "}", "", "function sub(a, b) {", "  return a - b", "}", ""].join("\n")

describe("Edit matching ladder", () => {
  it("exact text wins and replaces once", () => {
    const out = applyEdit(code, { old_string: "return a - b", new_string: "return b - a" })
    expect(out.strategy).toBe("exact")
    expect(out.content).toContain("return b - a")
    expect(out.replacements).toBe(1)
  })

  it("matches lines whose indentation or trailing space the model lost (line-trimmed) and keeps the file's indentation", () => {
    const out = applyEdit(code, { old_string: "const sum = a + b\nreturn sum", new_string: "const total = a + b\nreturn total" })
    expect(out.strategy).toBe("line-trimmed")
    expect(out.content).toContain("  const total = a + b\n  return total\n}")
  })

  it("matches a block whose indentation is shifted by a constant and re-indents the replacement", () => {
    const nested = ["class A {", "    method() {", "        if (x) {", "            run()", "        }", "    }", "}"].join("\n")
    // The model wrote the block with no base indentation but kept the relative one.
    const out = applyEdit(nested, { old_string: "if (x) {\n    run()\n}", new_string: "if (x) {\n    run()\n    done()\n}" })
    expect(out.strategy).toBe("line-trimmed")
    expect(out.content).toContain("        if (x) {\n            run()\n            done()\n        }")
  })

  it("matches a single line with different inner whitespace", () => {
    const out = applyEdit("call(a,   b)\n", { old_string: "call(a, b)", new_string: "call(a, b, c)" })
    expect(out.strategy).toBe("whitespace")
    expect(out.content).toBe("call(a, b, c)\n")
  })

  it("matches by first and last line when the middle drifted a little", () => {
    const text = ["start() {", "  one()", "  two()", "  three()", "end() }", ""].join("\n")
    const out = applyEdit(text, { old_string: "start() {\n  one()\n  twoo()\n  three()\nend() }", new_string: "replaced" })
    expect(out.strategy).toBe("block-anchor")
    expect(out.content).toBe("replaced\n")
  })

  it("refuses an ambiguous match and says how to fix it, unless replace_all", () => {
    const text = "x = 1\ny = 1\nz = 1\n"
    expect(() => applyEdit(text, { old_string: "= 1", new_string: "= 2" })).toThrow(/occurs 3 times/)
    const all = applyEdit(text, { old_string: "= 1", new_string: "= 2", replace_all: true })
    expect(all.replacements).toBe(3)
    expect(all.content).toBe("x = 2\ny = 2\nz = 2\n")
  })

  it("never picks between two fuzzy candidates", () => {
    const text = "  a()\n  b()\n\n    a()\n    b()\n"
    expect(() => applyEdit(text, { old_string: "a()\nb()", new_string: "c()" })).toThrow(/occurs 2 times/)
  })

  it("reports the closest lines on a miss", () => {
    try {
      applyEdit(code, { old_string: "function sub(x, y) {\n  return x - y\n}", new_string: "nothing" })
      throw new Error("should have thrown")
    } catch (error) {
      const message = (error as Error).message
      expect(message).toMatch(/not found/)
      expect(message).toContain("function sub(a, b) {")
      expect(message).toMatch(/Copy old_string exactly/)
    }
    expect(closestText("alpha\nbeta\n", "zzzzzzzz qqqqqq")).toBeNull()
  })

  it("rejects identical strings and finds nothing for an empty needle", () => {
    expect(() => applyEdit(code, { old_string: "a", new_string: "a" })).toThrow(/same/)
    expect(findMatches(code, "")).toEqual([])
  })

  it("makes a patch shaped like Claude's structuredPatch", () => {
    const after = code.replace("return a - b", "return b - a")
    const [hunk] = structuredPatch(code, after)
    expect(hunk!.lines).toContain("-  return a - b")
    expect(hunk!.lines).toContain("+  return b - a")
    expect(hunk!.lines.some((line) => line.startsWith(" "))).toBe(true)
    expect(structuredPatch(code, code)).toEqual([])
  })

  it("replace_all never rides on an approximate block, and a tolerant match reports what it replaced", () => {
    const content = "function a() {\n  one()\n  two()\n}\nfunction a() {\n  one()\n  two()\n}\n"
    expect(() => applyEdit(content, { old_string: "function a() {\n  uno()\n  twoo()\n}", new_string: "x", replace_all: true })).toThrow()
    const once = applyEdit("x\n  foo()\n  bar()\ny\n", { old_string: "foo()\nbar()", new_string: "foo()\nbaz()" })
    expect(once.matchedText).toContain("foo()")
  })
})
