import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"

vi.mock("../../agent-processes/tools", () => ({ devServerCapRefusal: () => null }))
vi.mock("../../secrets/guard", () => ({ denyReason: () => null, protectedPathReason: () => null }))
vi.mock("../../secrets/hooks", () => ({ guardContextFor: () => ({}), logDeniedToolCall: () => {} }))
vi.mock("../../secrets/redactor", () => ({ getRedactorForChat: () => ({ size: 0 }) }))

import { planFileDenial } from "../guard"
import { withRetries } from "../retry-fetch"

describe("review fixes", () => {
  const dir = mkdtempSync(join(tmpdir(), "gora-plan-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it("plan mode: a plan file is a .md with plan in its name, and a link to code does not count", () => {
    writeFileSync(join(dir, "index.ts"), "x")
    symlinkSync(join(dir, "index.ts"), join(dir, "plan.md"))
    expect(planFileDenial(dir, { file_path: "plan.md" })).toMatch(/\.md/)
    expect(planFileDenial(dir, { file_path: "README.md" })).toMatch(/plan/)
    expect(planFileDenial(dir, { file_path: "docs/Plan-v2.md" })).toBeNull()
    expect(planFileDenial(dir, { file_path: "src/a.ts" })).toMatch(/plan/)
  })

  it("retries: a budget for the whole turn, and Retry-After 0 still waits the base pause", async () => {
    const delays: number[] = []
    let calls = 0
    const fetcher = (async () => { calls++; return new Response("x", { status: 503, headers: { "retry-after": "0" } }) }) as unknown as typeof fetch
    const wrapped = withRetries(fetcher, { baseMs: 500, budget: { remaining: 2 }, sleep: async (ms) => { delays.push(ms) } })
    const response = await wrapped("http://x")
    expect(response.status).toBe(503)
    expect(calls).toBe(3)
    expect(delays).toEqual([500, 500])
    expect((await wrapped("http://x")).status).toBe(503)
    expect(calls).toBe(4)
  })
})
