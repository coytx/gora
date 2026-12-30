/**
 * Bounds on what one run holds in memory (runs/run-memory.ts): synthetic, very large inputs, small outputs.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { createRedactor } from "../../../../shared/secrets/redact"
import { findDanglingToolCalls } from "../recovery"
import {
  ACCUMULATED_TEXT_CAP_BYTES, ACCUMULATED_TEXT_MARKER, capAccumulatedToolPart, createTextBudget, EVENT_PAYLOAD_CAP_BYTES,
  maxRunEventBytes, persistedEventPayload, pushBoundedLine, STDERR_KEEP_LINES, takeText,
} from "../run-memory"

// An open database and a vault with one value.
vi.mock("../../db", async (original) => ({ ...(await original<typeof import("../../db")>()), isDatabaseOpen: () => true, getSqlite: () => ({}) }))
vi.mock("../../secrets/transcript", () => ({
  redactMessagesForSubChat: (_database: unknown, _subChatId: string, messages: unknown[]) =>
    messages.map((message) => createRedactor([{ name: "KEY", value: "vault-value-0123456789" }]).redactDeep(message)),
}))

const root = mkdtempSync(join(tmpdir(), "gora-run-memory-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("accumulated answer text", () => {
  it("stops growing at the cap, writes one marker, then takes nothing", () => {
    const budget = createTextBudget()
    const delta = "a".repeat(64 * 1024)
    let kept = 0, markers = 0
    // 64 MB streamed
    for (let i = 0; i < 1024; i++) {
      const taken = takeText(budget, delta)
      kept += taken.length
      if (taken.includes(ACCUMULATED_TEXT_MARKER)) markers++
    }
    expect(markers).toBe(1)
    expect(kept).toBeLessThanOrEqual(ACCUMULATED_TEXT_CAP_BYTES / 2 + ACCUMULATED_TEXT_MARKER.length)
    expect(kept).toBeGreaterThan(ACCUMULATED_TEXT_CAP_BYTES / 2 - delta.length)
    expect(takeText(budget, "more")).toBe("")
  })

  it("passes an ordinary answer through untouched", () => {
    const budget = createTextBudget()
    expect(takeText(budget, "hello ")).toBe("hello ")
    expect(takeText(budget, "world")).toBe("world")
    expect(budget.capped).toBe(false)
  })
})

describe("tool output kept in memory", () => {
  it("is cut to head and tail and spilled to a file as soon as it is accumulated", () => {
    const output = `${"START".padEnd(1000, "-")}${"m".repeat(6 * 1024 * 1024)}${"END".padStart(1000, "-")}`
    const parts: any[] = [{ type: "text", text: "hi" }, { type: "tool-Read", toolCallId: "call-1", state: "result", input: { file_path: "/f" }, output, result: output }]
    capAccumulatedToolPart(parts, 1, "sub-1", { root })
    expect(parts[1].truncated).toBe(true)
    expect(parts[1].fullBytes).toBeGreaterThan(6 * 1024 * 1024)
    expect(String(parts[1].output).length).toBeLessThan(40_000)
    expect(parts[1].output).toContain("START")
    expect(parts[1].output).toContain("END")
    // The complete text is kept on disk, once (output and result are the same text).
    const files = readdirSync(join(root, "sub-1"))
    expect(files).toEqual(["call-1.txt"])
    expect(readFileSync(join(root, "sub-1", "call-1.txt"), "utf8")).toBe(output)
    // A second pass changes nothing.
    const first = parts[1]
    capAccumulatedToolPart(parts, 1, "sub-1", { root })
    expect(parts[1]).toBe(first)
  })

  it("masks vault values before the cut: neither the spill file nor the kept head holds one, whole or split", () => {
    // The value straddles the end of the kept head.
    const output = `${"a".repeat(24 * 1024 - 10)}vault-value-0123456789${"b".repeat(200_000)}`
    const parts: any[] = [{ type: "tool-Bash", toolCallId: "env", state: "result", output, result: output }]
    capAccumulatedToolPart(parts, 0, "sub-secret", { root })
    expect(parts[0].truncated).toBe(true)
    expect(String(parts[0].output)).not.toContain("vault-val")
    expect(readFileSync(join(root, "sub-secret", "env.txt"), "utf8")).not.toContain("vault-value")
  })

  it("leaves a small output and a non-tool part alone", () => {
    const parts: any[] = [{ type: "text", text: "x".repeat(1_000_000) }, { type: "tool-Bash", toolCallId: "c", output: "ok" }]
    const before = [...parts]
    capAccumulatedToolPart(parts, 0, "s", { root })
    capAccumulatedToolPart(parts, 1, "s", { root })
    expect(parts).toEqual(before)
    expect(parts[0]).toBe(before[0])
  })
})

describe("process stderr lines", () => {
  it("keeps the newest lines and clips a long one", () => {
    const lines: string[] = []
    for (let i = 0; i < 50_000; i++) pushBoundedLine(lines, `line ${i}`)
    pushBoundedLine(lines, "z".repeat(1_000_000))
    expect(lines).toHaveLength(STDERR_KEEP_LINES)
    expect(lines[lines.length - 2]).toBe("line 49999")
    expect(lines[lines.length - 1].length).toBeLessThan(10_000)
  })
})

describe("persisted run events", () => {
  it("cuts a 20 MB tool output in the stored copy without serialising it first (the cut marker is in the text, no new keys)", () => {
    const chunk = { type: "tool-output-available", toolCallId: "c", output: "q".repeat(20 * 1024 * 1024) }
    const payload = persistedEventPayload(chunk)
    expect(payload.length).toBeLessThan(EVENT_PAYLOAD_CAP_BYTES)
    const stored = JSON.parse(payload)
    expect(Object.keys(stored).sort()).toEqual(["output", "toolCallId", "type"])
    expect(stored.output).toMatch(/обрезано \d+ КБ/)
  })

  it("keeps an output under the cap and every other chunk exactly", () => {
    const small = { type: "tool-output-available", toolCallId: "c", output: "z".repeat(100_000) }
    expect(persistedEventPayload(small)).toBe(JSON.stringify(small))
    const delta = { type: "text-delta", id: "t", delta: "hello" }
    expect(persistedEventPayload(delta)).toBe(JSON.stringify(delta))
  })

  it("reads the per-run limit from the environment, 192 MB by default", () => {
    expect(maxRunEventBytes({})).toBe(192 * 1024 * 1024)
    expect(maxRunEventBytes({ GORA_RUN_MAX_EVENT_BYTES: "5000" } as NodeJS.ProcessEnv)).toBe(5000)
    expect(maxRunEventBytes({ GORA_RUN_MAX_EVENT_BYTES: "nope" } as NodeJS.ProcessEnv)).toBe(192 * 1024 * 1024)
  })
})

describe("restart recovery reads tool events without their payloads", () => {
  it("finds dangling tool calls from the two fields SQLite extracts, as from whole payloads", () => {
    const byFields = [
      { seq: 1, type: "tool-input-available", toolCallId: "a", toolName: "Bash" },
      { seq: 2, type: "tool-input-available", toolCallId: "b", toolName: "Read" },
      { seq: 3, type: "tool-output-available", toolCallId: "a", toolName: null },
      { seq: 4, type: "tool-input-available", toolCallId: null, toolName: null },
    ]
    const byPayload = byFields.map((row) => ({ seq: row.seq, type: row.type, payload: JSON.stringify({ toolCallId: row.toolCallId, toolName: row.toolName }) }))
    expect(findDanglingToolCalls(byFields)).toEqual([{ toolCallId: "b", toolName: "Read", seq: 2 }])
    expect(findDanglingToolCalls(byPayload)).toEqual(findDanglingToolCalls(byFields))
  })
})
