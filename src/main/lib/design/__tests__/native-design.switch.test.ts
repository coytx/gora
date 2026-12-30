/** The switch `design` through the product's own entry points, with the real `gora-core` (`GORA_CORE_BIN`). */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { memoryKv } from "../../structure/__tests__/memory-kv"

const state = vi.hoisted(() => ({ kv: null as unknown as ReturnType<typeof import("../../structure/__tests__/memory-kv")["memoryKv"]>, root: "", killOn: null as null | (() => void) }))
vi.mock("../../db", async (orig) => ({
  ...(await orig<typeof import("../../db")>()),
  isDatabaseOpen: () => true,
  getSqlite: () => ({
    prepare: (sql: string) => {
      const statement = state.kv.prepare(sql)
      return { ...statement, get: (...values: unknown[]) => { state.killOn?.(); return (statement.get as (...v: unknown[]) => unknown)(...values) } }
    },
  }),
}))
vi.mock("../../structure/tool-run", async (orig) => ({
  ...(await orig<typeof import("../../structure/tool-run")>()),
  resolveChatInfo: () => ({ projectId: "p1", root: state.root, projectPath: state.root }),
}))

import { resetNativeHealth } from "../../native/health"
import { setNativeCoreForTests } from "../../native/index"
import { NativeSupervisor } from "../../native/supervisor"
import { setStructureEnabled } from "../../structure/kv-store"
import { setDesignSwitchSeams, withoutRunTimes } from "../native"
import { registerDesignHost } from "../native-host"
import { runDesignTool } from "../tool-run"
import { completeBrandFixture, screenFixture } from "./helpers"

const binary = process.env.GORA_CORE_BIN
const dirs: string[] = []
const lines: string[] = []
let supervisor: NativeSupervisor

const fresh = (options: ConstructorParameters<typeof NativeSupervisor>[0] = {}) => {
  resetNativeHealth()
  supervisor = new NativeSupervisor({ log: () => {}, ...options })
  setNativeCoreForTests(supervisor)
  registerDesignHost({})
  state.killOn = null
  state.kv = memoryKv()
  setStructureEnabled("p1", true, state.kv)
  state.root = mkdtempSync(join(tmpdir(), "ndsw-"))
  dirs.push(state.root)
  lines.length = 0
}
const mode = (value: "off" | "shadow" | "on", onShadow?: (done: Promise<void>) => void) =>
  setDesignSwitchSeams({ mode: value, log: (line) => lines.push(line), ...(onShadow ? { onShadow } : {}) })
const tool = (args: Record<string, unknown>) => runDesignTool(args, { chatId: "chat-1" } as never, "orchestrator")
const kill = () => () => {
  state.killOn = null
  process.kill(supervisor.state().pid!, "SIGKILL")
}
const SCREEN = { action: "set_screen", key: "screen:web/orders.list", data: screenFixture() }
const file = () => join(state.root, ".gora/design/screens/web/orders.list.json")

// which of the two runs found the stored scan fresh is a matter of timing, not of the files
it("shadow does not compare whether a run had to scan again", () => {
  const answer = (rescanned: boolean) => ({ ok: true, code: { scannedAt: rescanned ? 2 : 1, rescanned } })
  expect(withoutRunTimes(answer(true))).toEqual(withoutRunTimes(answer(false)))
})

describe.skipIf(!binary || !existsSync(binary))("the design switch", () => {
  afterEach(async () => {
    setDesignSwitchSeams({})
    await supervisor.stop()
    setNativeCoreForTests(null)
  })
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

  it("off starts no process; on answers and writes like TypeScript", async () => {
    fresh()
    mode("off")
    const expected = [await tool({ action: "set_brand", data: completeBrandFixture(), replace: true }), await tool(SCREEN), await tool({ action: "get" })]
    const text = readFileSync(file(), "utf8")
    const root = state.root
    expect(supervisor.state().pid).toBeNull()

    fresh()
    mode("on")
    const actual = [await tool({ action: "set_brand", data: completeBrandFixture(), replace: true }), await tool(SCREEN), await tool({ action: "get" })]
    expect(supervisor.state().pid).not.toBeNull()
    expect(JSON.stringify(actual).split(state.root).join("R")).toBe(JSON.stringify(expected).split(root).join("R"))
    expect(readFileSync(file(), "utf8")).toBe(text)
    expect(lines).toStrictEqual([])
  })

  it("shadow answers with TypeScript, compares reads and never runs a write", async () => {
    fresh()
    const compared: Promise<void>[] = []
    mode("shadow", (done) => compared.push(done))
    expect((await tool(SCREEN)).ok).toBe(true)
    expect(supervisor.state().pid).toBeNull()
    await tool({ action: "get" })
    await tool({ action: "check" })
    await Promise.all(compared)
    expect(lines.length).toBe(2)
    for (const line of lines) expect(line).toMatch(/design tool shadow: same; ts \d+ ms, native \d+ ms/)
  })

  it("on without a binary is TypeScript", async () => {
    fresh({ findBinary: () => null })
    mode("on")
    expect((await tool(SCREEN)).ok).toBe(true)
    expect((await tool({ action: "get" })).ok).toBe(true)
    expect(existsSync(file())).toBe(true)
    expect(supervisor.state().pid).toBeNull()
  })

  it("a read is done by TypeScript after the process dies; a write is not done again", async () => {
    fresh()
    mode("on")
    await tool(SCREEN)
    state.killOn = kill()
    expect((await tool({ action: "get" })).ok).toBe(true)
    expect(lines.join("\n")).toContain("design tool: TypeScript used")

    fresh()
    mode("on")
    await tool({ action: "get" })
    state.killOn = kill()
    const answer = await tool(SCREEN)
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining("may or may not have been made") })
    // killed at its first question to Node, before the write: TypeScript did not do it either
    expect(existsSync(file())).toBe(false)
  })
})
