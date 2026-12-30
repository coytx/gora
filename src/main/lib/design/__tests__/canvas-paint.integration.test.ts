/**
 * The switch `paint` against the real `gora-core` with a fake browser: who draws what, the browser's turn when the painter
 * declines, is killed or hangs, and the one line of a shadow run. Needs `GORA_CORE_BIN` (built with the painter).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { availableParallelism, loadavg, tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { memoryKv } from "../../structure/__tests__/memory-kv"

const kv = memoryKv()
const project = { id: "p1", path: "" }
const asked: string[] = []
vi.mock("../../db", () => ({
  getSqlite: () => kv,
  isDatabaseOpen: () => true,
  getDatabase: () => ({ select: () => ({ from: () => ({ where: () => ({ get: () => project }) }) }) }),
  projects: { id: "id", path: "path" },
}))
vi.mock("drizzle-orm", async (orig) => ({ ...(await orig<typeof import("drizzle-orm")>()), eq: () => ({}) }))
vi.mock("../../device-file-scope", () => ({ assertDevicePath: () => undefined }))
const BROWSER = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64")
vi.mock("../../chat-files/screenshot-tool", async (orig) => ({
  ...(await orig<typeof import("../../chat-files/screenshot-tool")>()),
  findBrowser: () => ({ executable: "/fake", libraryPaths: [] }),
  captureDetailed: async () => {
    asked.push("shot")
    return { png: BROWSER, evaluated: { boxes: {}, ran: false } }
  },
}))

import { nativeCore, nativeStatus, setNativeCoreForTests, setNativeSwitches, stopNativeCore } from "../../native"
import { resetNativeHealth } from "../../native/health"
import { forgetNativeSwitches } from "../../native/switches"
import { designRouter } from "../../trpc/routers/design"
import { canvasBrowser } from "../canvas-browser"
import { paintBoard } from "../canvas-paint"
import { ReadyAnswer } from "../canvas-native"
import { runCanvasAnswer } from "../canvas-tool-run"

const ready = !!process.env.GORA_CORE_BIN && process.platform === "linux"
const picture = canvasBrowser.picture
const root = ready ? mkdtempSync(join(tmpdir(), "canvas-paint-switch-")) : ""
project.path = root
const owner = () => designRouter.createCaller({ identity: { kind: "local-renderer", windowId: 1 }, getWindow: () => null } as never)
const lines: string[] = []
const warn = console.warn.bind(console)
type R = Record<string, any>

const tool = async (args: unknown): Promise<R> => {
  const answer = await runCanvasAnswer(args, { chatId: "c1" } as never, "orchestrator", {
    resolveRoot: () => ({ projectId: "p1", root, projectPath: root }), enabled: true, sqlite: kv, skill: false, fontEnv: null, gates: false,
    shotsDir: join(root, "shots"),
  })
  return answer instanceof ReadyAnswer ? JSON.parse(answer.text) as R : answer
}
const switches = (paint: "off" | "shadow" | "on"): void => {
  forgetNativeSwitches()
  setNativeSwitches({ canvas: "on", design: "on", paint }, kv)
  resetNativeHealth()
  asked.length = 0
}
const png = (url: string): Buffer => Buffer.from(url.slice(url.indexOf(",") + 1), "base64")
const shot = async (id: string): Promise<Buffer> => png((await owner().canvasShot({ projectId: "p1", id })).png)
const isPicture = (b: Buffer, width = 390): boolean => b.subarray(1, 4).toString() === "PNG" && b.readUInt32BE(16) === width

/** A new process that already drew a picture, so that a kill lands in the work and not in its start. */
async function fresh(paint: "shadow" | "on" = "on"): Promise<void> {
  await stopNativeCore()
  setNativeCoreForTests(null)
  switches("on")
  expect(isPicture(await shot("plain"))).toBe(true)
  if (paint !== "on") switches(paint)
  asked.length = 0
}
/** `work` with the process killed `ms` after it started; says whether the kill came while the work was still going. */
async function killedDuring<T>(ms: number, work: () => Promise<T>): Promise<{ out: T; during: boolean }> {
  const pid = nativeCore().state().pid!
  let done = false, during = false
  const timer = setTimeout(() => { during = !done; try { process.kill(pid, "SIGKILL") } catch { /* gone */ } }, ms)
  const out = await work().finally(() => { done = true; clearTimeout(timer) })
  return { out, during }
}

describe.skipIf(!ready)("the switch paint", () => {
  beforeAll(async () => {
    console.warn = (...args: unknown[]) => { lines.push(args.join(" ")) }
    ;(canvasBrowser as { picture: unknown }).picture = async (_b: unknown, _html: string, v: { width: number; height: number }, work: (p: unknown) => Promise<unknown>) => {
      asked.push("picture")
      return work({ evaluate: async () => ({ boxes: {}, text: {} }), resize: async () => {}, screenshot: async () => BROWSER })
    }
    switches("off")
    const drawn = await tool({ action: "batch", ops: [
      { action: "draw", scene: `frame #plain Обычный 390x844 col\n  text "Хлеб и булки"\n  rect 100x40 fill=#336699` },
      { action: "draw", scene: `frame #odd Чужой 390x844 col\n  text "漢字かな"` },
    ] })
    expect(drawn.ok, JSON.stringify(drawn)).toBe(true)
  }, 120_000)
  afterAll(async () => {
    console.warn = warn
    ;(canvasBrowser as { picture: unknown }).picture = picture
    await stopNativeCore()
    if (root) rmSync(root, { recursive: true, force: true })
  })

  it("leaves every picture to the browser when off", async () => {
    switches("off")
    expect(await shot("plain")).toEqual(BROWSER)
    const theirs = (await tool({ action: "shot", board: "plain" })).shots as R[]
    expect(theirs.map((s) => [s.theme, s.size])).toEqual([["light", "390x844"], ["dark", "390x844"]])
    expect(asked).toEqual(["shot", "picture", "picture"])
    expect(nativeStatus().features.paint).toBeUndefined()
  }, 60_000)

  it("draws without the browser when on, and leaves it what it would not draw alike", async () => {
    switches("on")
    // what the design tool in `gora-core` asks before a frame
    expect((await nativeCore().call("ping.host", { m: "paint.mode" })).value).toBe("on")
    expect(isPicture(await shot("plain"))).toBe(true)
    const own = await tool({ action: "shot", board: "plain" })
    expect((own.shots as R[]).map((s) => isPicture(readFileSync(s.path), 780))).toEqual([true, true])
    const view = await owner().canvasView({ projectId: "p1", id: "plain", maxWidth: 300, maxHeight: 300, fit: "slice", top: 300 })
    expect(png(view.png).subarray(1, 4).toString()).toBe("PNG")
    expect(asked).toEqual([])

    expect(await shot("odd")).toEqual(BROWSER)
    const theirs = await tool({ action: "shot", board: "odd" })
    expect((theirs.shots as R[]).map((s) => readFileSync(s.path))).toEqual([BROWSER, BROWSER])
    expect(asked).toEqual(["shot", "picture", "picture"])
    expect(lines.some((l) => l.includes("paint: the browser draws") && l.includes("unsupported"))).toBe(true)
    // the refusal is counted, not held against the process
    expect(nativeStatus().features.paint).toMatchObject({ failures: 0, fallbacks: 1 })
  }, 60_000)

  it("gives the browser its turn when the sidecar is killed, and draws again after it", async () => {
    // killed with the call inside, at growing delays
    const outcomes: string[] = []
    for (let n = 0; n < 10; n++) {
      await fresh()
      const { out, during } = await killedDuring(n, () => shot("plain"))
      expect(out.equals(BROWSER) || isPicture(out)).toBe(true)
      outcomes.push(`${during ? "during" : "after"}:${out.equals(BROWSER) ? "browser" : "painter"}`)
    }
    console.log(`killed during a view: ${outcomes.join(" ")}`)
    expect(outcomes).toContain("during:browser")
    await fresh()
  }, 120_000)

  it("saves a board once or not at all when killed inside a tool call that draws and shoots", async () => {
    const outcomes: string[] = []
    for (let n = 0; n < 10; n++) {
      await fresh()
      const { out: answer, during } = await killedDuring(n * 6, () => tool({ action: "batch", ops: [
        { action: "draw", scene: `frame #k${n} Убит${n} 390x844 col\n  text "Ржаной хлеб ${n}"` },
        { action: "shot", board: `k${n}` },
      ] }))
      if (!answer.ok) expect(JSON.stringify(answer)).toContain("some of it may be saved")
      await fresh()
      const listed = JSON.stringify(await tool({ action: "get" }))
      const saved = listed.split(`Убит${n}`).length - 1
      expect(saved).toBeLessThanOrEqual(1)
      if (answer.ok) expect(saved).toBe(1)
      // the canvas still takes a shot of what was saved
      if (saved) expect((await tool({ action: "shot", board: `k${n}` })).shots).toHaveLength(2)
      outcomes.push(`${during ? "during" : "after"}:${answer.ok ? "answered" : "cut"}/${saved ? "saved" : "not saved"}`)
    }
    console.log(`killed during draw and shot: ${outcomes.join(" ")}`)
    expect(outcomes.join(" ")).toContain("during:")
  }, 120_000)

  it("gives the browser its turn when the sidecar hangs", async () => {
    await fresh()
    const pid = nativeCore().state().pid!
    process.kill(pid, "SIGSTOP")
    const started = Date.now()
    expect(await paintBoard({ root, id: "plain", theme: "light", stored: true })).toBeNull()
    console.log(`a hung sidecar gave way after ${Date.now() - started} ms`)
    setNativeCoreForTests(null)
    try { process.kill(pid, "SIGKILL") } catch { /* the supervisor killed it */ }
  }, 120_000)

  it("logs one line in shadow and answers with the browser's picture", async () => {
    await fresh("shadow")
    lines.length = 0
    // the painter rests while the machine is loaded
    const loaded = (): boolean => loadavg()[0]! > availableParallelism() * 0.75
    const busy = loaded()
    expect(await shot("plain")).toEqual(BROWSER)
    expect(await shot("plain")).toEqual(BROWSER)
    if (busy || loaded()) return console.log("the machine is loaded: no shadow drawing to check")
    await vi.waitFor(() => expect(lines.filter((l) => l.includes("paint shadow view:"))).toHaveLength(1), { timeout: 20_000, interval: 100 })
    await new Promise((r) => setTimeout(r, 500))
    const said = lines.filter((l) => l.includes("paint shadow"))
    console.log(said.join("\n"))
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/1x1 browser, 390x844 paint, [\d.]+% of pixels differ, browser \d+ ms, paint \d+ ms/)
    expect(said[0]).not.toContain("Хлеб")

    // the canvas tool's own shadow drawing, inside `gora-core`
    await fresh("shadow")
    lines.length = 0
    const theirs = await tool({ action: "shot", board: "plain" })
    expect((theirs.shots as R[]).map((s) => readFileSync(s.path))).toEqual([BROWSER, BROWSER])
    await vi.waitFor(() => expect(lines.filter((l) => l.includes("paint shadow board:"))).toHaveLength(1), { timeout: 20_000, interval: 100 })
    console.log(lines.filter((l) => l.includes("paint shadow")).join("\n"))
  }, 60_000)
})
