import { afterEach, describe, expect, it, vi } from "vitest"
import type { ExtractResult } from "../../structure/extract/types"
import { setNativeCoreForTests } from "../index"
import { scanProject } from "../project-scan"
import { NativeSupervisor } from "../supervisor"
import { FakeChild } from "./fake-child"

const result = (patch: Partial<ExtractResult> = {}): ExtractResult => ({
  items: [], stacks: ["hono"], filesScanned: 2, truncated: false, warnings: [], durationMs: 5,
  logic: { v: 1, source: "extract", extractedAt: 1, flows: [], apps: [], clientCalls: [], modules: [], edges: [], truncated: false, warnings: [] },
  ...patch,
})

function sidecar(answer: (child: FakeChild, id: unknown) => void) {
  const child = new FakeChild()
  child.onCall = (head) => answer(child, head.id)
  setNativeCoreForTests(new NativeSupervisor({ findBinary: () => "/bin/gora-core", spawn: () => child, log: () => {} }))
  return child
}
const answers = (value: ExtractResult, logicUnserialisable = false) => (child: FakeChild, id: unknown) =>
  child.say({ t: "ok", id, r: { logicUnserialisable } }, Buffer.from(JSON.stringify(value)))

afterEach(() => setNativeCoreForTests(null))

describe("scanProject", () => {
  const typescript = async () => result()

  it("is TypeScript when off", async () => {
    const child = sidecar(answers(result({ filesScanned: 9 })))
    expect((await scanProject({ root: "/p" }, { mode: "off", typescript })).filesScanned).toBe(2)
    expect(child.sent).toHaveLength(0)
  })

  it("takes the sidecar's result when on, and sends the owner's texts", async () => {
    const child = sidecar(answers(result({ filesScanned: 9 })))
    expect((await scanProject({ root: "/p", now: Date.now }, { mode: "on", typescript })).filesScanned).toBe(9)
    const p = child.sent[0]!.head.p as { root: string; texts: { unrecognisedWarning: string } }
    expect(p.root).toBe("/p")
    expect(p.texts.unrecognisedWarning).toContain("{unit}")
  })

  it("falls back on an error and when the logic cannot be written", async () => {
    const log = vi.fn()
    sidecar((child, id) => child.say({ t: "err", id, code: "PANIC", message: "boom" }))
    expect((await scanProject({ root: "/p" }, { mode: "on", typescript, log })).filesScanned).toBe(2)
    expect(log.mock.calls[0]![0]).toContain("boom")
    sidecar(answers(result({ filesScanned: 9 }), true))
    expect((await scanProject({ root: "/p" }, { mode: "on", typescript, log })).filesScanned).toBe(2)
  })

  it("keeps injected file systems in TypeScript", async () => {
    const child = sidecar(answers(result({ filesScanned: 9 })))
    const fs = { listFiles: async () => [], readFile: async () => "" }
    expect((await scanProject({ root: "/p", fs }, { mode: "on", typescript })).filesScanned).toBe(2)
    expect(child.sent).toHaveLength(0)
  })

  it("logs both times and the paths that differ in shadow mode", async () => {
    const lines: string[] = []
    let done!: Promise<void>
    const run = () => scanProject({ root: "/p" }, { mode: "shadow", typescript, log: (l) => lines.push(l), onShadow: (d) => { done = d } })

    sidecar(answers(result({ durationMs: 900 })))
    const mine = await run()
    mine.warnings.push("added by the caller")
    await done
    expect(lines.at(-1)).toMatch(/^scan shadow: same; ts \d+ ms, native \d+ ms, 2 files$/)

    sidecar(answers(result({ stacks: ["express"] })))
    expect((await run()).stacks).toEqual(["hono"])
    await done
    expect(lines.at(-1)).toContain("DIFFERENT at stacks[0]")
    expect(lines.at(-1)).not.toContain("express")
  })
})
