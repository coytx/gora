/** One writer of `.gora/design` at a time between this process and the real `gora-core`, while the latter is in the middle of a write. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest"
import { memoryKv } from "../../structure/__tests__/memory-kv"
import { nativeCore, setNativeCoreForTests, stopNativeCore } from "../../native"
import { noteCall, resetNativeHealth } from "../../native/health"
import { NativeSupervisor } from "../../native/supervisor"
import { syncBrandToCanvas } from "../canvas-brand-sync"
import { placeCanvasBoards, readCanvas } from "../canvas-store"
import { runCanvasTool } from "../canvas-tool-run"
import { newGenId, writeHtml } from "../provider/store"
import { completeBrandFixture } from "./helpers"

const roots: string[] = []
const temp = (): string => { const r = mkdtempSync(join(tmpdir(), "cnt-")); roots.push(r); return r }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
type R = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const call = (root: string, args: unknown, extra: Record<string, unknown> = {}) =>
  runCanvasTool(args, { chatId: "a" } as never, "orchestrator", {
    resolveRoot: () => ({ projectId: "p1", root, projectPath: "/main" }), enabled: true, sqlite: memoryKv(), gates: false, skill: false, fontEnv: null, browser: null, stopped: () => false, ...extra,
  } as never) as Promise<R>

const HOME = "frame #home Главная 390x844 col pad=16\n  text #t \"a\""

/** An agent's draw that gora-core is in the middle of, holding the folder's turn, until `release`. */
async function underWay(root: string): Promise<{ done: Promise<R>; release(): void }> {
  await call(root, { action: "draw", scene: HOME })
  let release!: () => void
  let asked!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const reached = new Promise<void>((resolve) => { asked = resolve })
  const done = call(root, { action: "draw", board: "home", scene: "rect #pic 9x9 fill=img:g.png/cover" }, {
    locateImage: async () => {
      asked()
      await gate
      const real = join(root, "g.png")
      writeFileSync(real, Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex"))
      return { ok: true, real }
    },
  })
  await reached
  return { done, release }
}

/** Which of these have not ended after a moment. */
async function waiting(work: Record<string, Promise<unknown>>): Promise<string[]> {
  const ended = new Set<string>()
  for (const [name, promise] of Object.entries(work)) void promise.finally(() => ended.add(name)).catch(() => {})
  await sleep(700)
  return Object.keys(work).filter((name) => !ended.has(name))
}

const before = process.env.GORA_NATIVE
beforeEach(async () => {
  await stopNativeCore()
  setNativeCoreForTests(new NativeSupervisor({ log: () => {} }))
  resetNativeHealth()
  process.env.GORA_NATIVE = "on"
})
afterEach(async () => { await stopNativeCore() })
afterAll(() => {
  process.env.GORA_NATIVE = before
  setNativeCoreForTests(null)
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

describe.skipIf(!process.env.GORA_CORE_BIN)("turns at the design folder", () => {
  test("the writers TypeScript keeps wait for the write gora-core is making", async () => {
    const root = temp()
    const agent = await underWay(root)
    const work = {
      reference: writeHtml(root, newGenId(), 0, "<p>x</p>"),
      brand: syncBrandToCanvas(root, completeBrandFixture() as never),
    }
    expect(await waiting(work)).toEqual(["reference", "brand"])
    agent.release()
    expect((await agent.done).ok).toBe(true)
    await work.reference
    expect(await work.brand).toMatchObject({ synced: true })
  }, 60_000)

  test("after a pause TypeScript writes only once gora-core's write has ended", async () => {
    const root = temp()
    const agent = await underWay(root)
    for (let i = 0; i < 5; i++) noteCall("canvas", 1, "CRASHED", Date.now(), () => {})
    // not through `exclusive`: in this process the agent's call holds that turn anyway
    const work = { drag: placeCanvasBoards(root, [{ id: "home", x: 500, y: 70 }]), brand: syncBrandToCanvas(root, completeBrandFixture() as never) }
    expect(await waiting(work)).toEqual(["drag", "brand"])
    agent.release()
    expect((await agent.done).ok).toBe(true)
    await work.drag
    await work.brand
    const home = (await readCanvas(root)).doc.boards[0]!
    expect([home.header.x, home.header.y, home.nodes.length]).toEqual([500, 70, 3])
  }, 60_000)

  test("a sidecar that hangs in a long agent call is ended within the heartbeat, not after the call's 15 minutes", async () => {
    const root = temp()
    const agent = await underWay(root)
    const pid = nativeCore().state().pid!
    const started = Date.now()
    process.kill(pid, "SIGSTOP")
    try {
      const answer = await agent.done
      expect(answer.ok).toBe(false)
      expect(String(answer.error)).toContain("CRASHED")
      expect(Date.now() - started).toBeLessThan(45_000)
    } finally {
      agent.release()
      try { process.kill(pid, "SIGKILL") } catch { /* ended already */ }
    }
  }, 120_000)
})
