import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  capToolOutputsInMessages,
  capToolPart,
  capToolValue,
  cutText,
  readToolOutputBounded,
  readToolOutputFile,
  safeToolFileName,
  TOOL_OUTPUT_CAP_BYTES,
  toolOutputPath,
  writeToolOutputFile,
} from "../tool-output-cap"

const KB = 1024
const big = (kb: number, ch = "a") => ch.repeat(kb * KB)
const roots: string[] = []
const tempRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "gora-tool-cap-"))
  roots.push(root)
  return root
}
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })))

const readPart = (output: unknown, extra: Record<string, unknown> = {}) => ({
  type: "tool-Read",
  toolCallId: "toolu_01",
  input: { file_path: "/a" },
  state: "output-available",
  output,
  ...extra,
})

describe("cutText", () => {
  it("keeps head 24 KiB, tail 8 KiB and a marker with the cut size", () => {
    const text = `HEAD${big(10)}${"m".repeat(200 * KB)}${big(10)}TAIL`
    const cut = cutText(text)
    expect(cut.startsWith("HEAD")).toBe(true)
    expect(cut.endsWith("TAIL")).toBe(true)
    expect(cut).toMatch(/… обрезано \d+ КБ …/)
    expect(Buffer.byteLength(cut)).toBeLessThan(33 * KB)
  })

  it("never splits a multi-byte character", () => {
    const cut = cutText("я".repeat(100_000))
    expect(cut).not.toContain("�")
  })
})

describe("capToolValue", () => {
  it("leaves outputs at or under the cap alone", () => {
    expect(capToolValue(big(10))).toBeNull()
    expect(capToolValue("x".repeat(TOOL_OUTPUT_CAP_BYTES))).toBeNull()
    expect(capToolValue({ content: big(10) })).toBeNull()
    expect(capToolValue(null)).toBeNull()
    expect(capToolValue(undefined)).toBeNull()
    expect(capToolValue(42)).toBeNull()
  })

  it("cuts a string over the cap", () => {
    const capped = capToolValue(big(300))!
    expect(capped.fullBytes).toBe(300 * KB)
    expect(capped.fullText).toHaveLength(300 * KB)
    expect(Buffer.byteLength(capped.value as string)).toBeLessThan(TOOL_OUTPUT_CAP_BYTES)
  })

  it("keeps the shape of an object and cuts its long strings", () => {
    const capped = capToolValue({ type: "text", file: { filePath: "/x", content: big(300), numLines: 9 }, success: true })!
    const value = capped.value as any
    expect(value.success).toBe(true)
    expect(value.file.filePath).toBe("/x")
    expect(value.file.numLines).toBe(9)
    expect(value.file.content).toMatch(/обрезано/)
    expect(JSON.stringify(value).length).toBeLessThan(TOOL_OUTPUT_CAP_BYTES)
  })

  it("falls back to a marker when many medium strings stay over the cap", () => {
    const lines = Array.from({ length: 400 }, () => big(1))
    const capped = capToolValue({ lines })!
    expect((capped.value as any).__goraTruncated).toBe(true)
    expect((capped.value as any).bytes).toBe(capped.fullBytes)
  })
})

describe("capToolPart", () => {
  it("cuts the output, marks the part and spills the full text", () => {
    const root = tempRoot()
    const text = big(500, "z")
    const part = readPart(text)
    const next = capToolPart(part, "sub-1", { root }) as any
    expect(next).not.toBe(part)
    expect(part.output).toBe(text)
    expect(next.truncated).toBe(true)
    expect(next.fullBytes).toBe(500 * KB)
    expect(next.output).toMatch(/обрезано/)
    expect(next.toolCallId).toBe("toolu_01")
    expect(next.input).toEqual(part.input)
    expect(readFileSync(join(root, "sub-1", "toolu_01.txt"), "utf8")).toBe(text)
  })

  it("writes the spill file with mode 0600 and creates directories lazily", () => {
    const root = join(tempRoot(), "later")
    expect(existsSync(root)).toBe(false)
    capToolPart(readPart(big(100)), "sub-2", { root })
    expect(statSync(join(root, "sub-2", "toolu_01.txt")).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, "sub-2")).mode & 0o777).toBe(0o700)
  })

  it("makes no file for a small output", () => {
    const root = join(tempRoot(), "none")
    const part = readPart("small")
    expect(capToolPart(part, "sub-3", { root })).toBe(part)
    expect(existsSync(root)).toBe(false)
  })

  it("is idempotent", () => {
    const root = tempRoot()
    const once = capToolPart(readPart(big(200)), "sub-4", { root })
    expect(capToolPart(once, "sub-4", { root })).toBe(once)
  })

  it("keeps one file when output and result are the same text, two when they differ", () => {
    const root = tempRoot()
    const text = big(100)
    capToolPart(readPart(text, { result: text }), "sub-5", { root })
    expect(existsSync(join(root, "sub-5", "toolu_01.result.txt"))).toBe(false)
    capToolPart(readPart(big(100, "p"), { result: big(100, "q") }), "sub-6", { root })
    expect(readToolOutputFile("sub-6", "toolu_01", "result", { root })).toBe(big(100, "q"))
    expect(readToolOutputFile("sub-6", "toolu_01", "output", { root })).toBe(big(100, "p"))
  })

  it("still cuts when the spill cannot be written", () => {
    const part = readPart(big(100))
    const next = capToolPart(part, "sub-7", { spill: () => { throw new Error("disk full") } }) as any
    expect(next.truncated).toBe(true)
    expect(next.output.length).toBeLessThan(40 * KB)
  })

  it("leaves other parts alone", () => {
    const text = { type: "text", text: big(200) }
    expect(capToolPart(text, "sub-8", { spill: () => {} })).toBe(text)
  })

  it("a file name cannot leave its directory", () => {
    const root = tempRoot()
    expect(safeToolFileName("../../etc/passwd")).not.toContain("/")
    expect(toolOutputPath("../x", "../../y.txt", { root }).startsWith(root)).toBe(true)
    writeToolOutputFile("sub-9", "a.txt", "hi", { root })
    expect(readToolOutputFile("sub-9", "a", "output", { root })).toBe("hi")
    expect(readToolOutputFile("sub-9", "../../a", "output", { root })).toBeNull()
  })
})

describe("readToolOutputBounded (what chats.getToolOutput serves)", () => {
  it("reads a small file whole and reports its size", () => {
    const root = tempRoot()
    writeToolOutputFile("sub-b1", "toolu_a.txt", "привет", { root })
    expect(readToolOutputBounded("sub-b1", "toolu_a", "output", 1024, { root })).toEqual({ text: "привет", bytes: 12, truncated: false })
  })

  it("holds at most maxBytes of a big file and never ends in half a character", () => {
    const root = tempRoot()
    writeToolOutputFile("sub-b2", "big.txt", "я".repeat(50_000), { root })
    const found = readToolOutputBounded("sub-b2", "big", "output", 1001, { root })!
    expect(found.truncated).toBe(true)
    expect(found.bytes).toBe(100_000)
    expect(found.text).toBe("я".repeat(500))
    expect(found.text).not.toContain("\uFFFD")
  })

  it("is null for a missing file and for names that try to leave the directory", () => {
    const root = tempRoot()
    writeToolOutputFile("sub-b3", "a.txt", "hi", { root })
    writeFileSync(join(root, "secret.txt"), "top secret")
    expect(readToolOutputBounded("sub-b3", "nope", "output", 100, { root })).toBeNull()
    for (const id of ["../secret", "..", "../../secret", "/secret", "sub-b3/../../secret"]) {
      expect(readToolOutputBounded("sub-b3", id, "output", 100, { root })).toBeNull()
      expect(readToolOutputBounded(id, "a", "output", 100, { root })).toBeNull()
    }
  })

  it("refuses a symbolic link and a directory in place of the file", () => {
    const root = tempRoot()
    writeFileSync(join(root, "outside.txt"), "outside")
    mkdirSync(join(root, "sub-b4"), { recursive: true })
    symlinkSync(join(root, "outside.txt"), join(root, "sub-b4", "link.txt"))
    mkdirSync(join(root, "sub-b4", "dir.txt"))
    expect(readToolOutputBounded("sub-b4", "link", "output", 100, { root })).toBeNull()
    expect(readToolOutputBounded("sub-b4", "dir", "output", 100, { root })).toBeNull()
  })

  it("answers `result` from the result file and falls back to the shared one", () => {
    const root = tempRoot()
    writeToolOutputFile("sub-b5", "t.txt", "out", { root })
    writeToolOutputFile("sub-b5", "t.result.txt", "res", { root })
    expect(readToolOutputBounded("sub-b5", "t", "result", 100, { root })!.text).toBe("res")
    expect(readToolOutputBounded("sub-b5", "t", "output", 100, { root })!.text).toBe("out")
  })
})

describe("capToolOutputsInMessages", () => {
  it("changes only oversized tool parts and keeps ids, order and text", () => {
    const root = tempRoot()
    const messages = [
      { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
      { id: "m2", role: "assistant", parts: [{ type: "text", text: "ok" }, readPart(big(200)), readPart("tiny", { toolCallId: "t2" })] },
    ]
    const out = capToolOutputsInMessages(messages, "sub-m", { root }) as any[]
    expect(out.map((m) => m.id)).toEqual(["m1", "m2"])
    expect(out[0]).toBe(messages[0])
    expect(out[1].parts[0]).toBe(messages[1]!.parts[0])
    expect(out[1].parts[1].truncated).toBe(true)
    expect(out[1].parts[2]).toBe(messages[1]!.parts[2])
    expect(capToolOutputsInMessages([messages[0]], "sub-m", { root })).toEqual([messages[0]])
  })

  it("returns the same array when nothing is over the cap", () => {
    const messages = [{ id: "a", role: "assistant", parts: [readPart("x")] }]
    expect(capToolOutputsInMessages(messages, "s", { spill: () => {} })).toBe(messages)
  })
})

describe("the compaction script uses the same rules", () => {
  it("cuts exactly like the server", async () => {
    const script = await import("../../../../scripts/compact-tool-outputs.mjs")
    const fixtures: unknown[] = [
      big(100, "я"),
      "x".repeat(70 * KB),
      { content: big(300), n: 1 },
      { lines: Array.from({ length: 400 }, () => big(1)) },
      readPart(big(90), { result: big(90) }) ,
    ]
    for (const fixture of fixtures.slice(0, 4)) {
      const a = capToolValue(fixture)
      const b = script.capToolValue(fixture)
      expect(b).toEqual(a)
    }
    const part = fixtures[4]
    const spilled: string[] = []
    const fromScript = script.capToolPart(part, (file: string) => spilled.push(file))
    expect(fromScript).toEqual(capToolPart(part, "s", { spill: () => {} }))
    expect(spilled).toEqual(["toolu_01.txt"])
  })
})

describe("a result kept twice", () => {
  const stored = (part: unknown) => (capToolOutputsInMessages([{ id: "m", role: "assistant", parts: [part] }], "s", { spill: () => {} })[0] as { parts: Record<string, unknown>[] }).parts[0]!

  it("is stored once when `result` repeats `output`, also after both were cut", () => {
    expect(stored(readPart("text", { result: "text" }))).toEqual(readPart("text"))
    expect(stored(readPart({ file: { content: "a" } }, { result: { file: { content: "a" } } }))).toEqual(readPart({ file: { content: "a" } }))
    const long = stored(readPart(big(90), { result: big(90) }))
    expect(long).not.toHaveProperty("result")
    expect(long).toMatchObject({ truncated: true, fullBytes: 90 * KB })
  })

  it("stays when it says something else or is read on its own", () => {
    for (const part of [
      readPart("text", { result: "other" }),
      readPart(undefined, { result: "only here" }),
      readPart({ success: false }, { result: { success: false } }),
      { ...readPart("answer", { result: "answer" }), type: "tool-AskUserQuestion" },
      { ...readPart("report", { result: "report" }), type: "tool-Task" },
    ]) expect(stored(part)).toEqual(part)
  })
})
