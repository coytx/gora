/**
 * `gora-core` killed (-9) in the middle of canvas work, and a full disk: nothing half-written, nothing done twice, the next call
 * works. Needs `GORA_CORE_BIN`; the placing and import cases also a real design folder (`GORA_CANVAS_DATA`, default
 * `/data/sample-design`), the last one a small file system at `GORA_FULL_DIR`.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { memoryKv } from "../../structure/__tests__/memory-kv"
import { nativeCore, setNativeCoreForTests, stopNativeCore } from "../../native"
import { NativeSupervisor } from "../../native/supervisor"
import { resetNativeHealth } from "../../native/health"
import { canvasCore } from "../canvas-core"
import { placeCanvasBoards, readCanvas, writeCanvasMedia } from "../canvas-store"
import { runCanvasTool } from "../canvas-tool-run"

const DATA = process.env.GORA_CANVAS_DATA ?? "/data/sample-design"
const FULL = process.env.GORA_FULL_DIR ?? "/full"
const roots: string[] = []
const temp = (base = tmpdir()): string => { const root = mkdtempSync(join(base, "canvas-crash-")); roots.push(root); return root }
const walk = (d: string, base = ""): string[] => (existsSync(join(d, base)) ? readdirSync(join(d, base)).flatMap((f) => { const rel = base ? `${base}/${f}` : f; return statSync(join(d, rel)).isDirectory() ? walk(d, rel) : [rel] }) : [])
const files = (root: string): string[] => walk(join(root, ".gora/design")).filter((f) => !f.startsWith("canvas-shots/")).sort()
/** 0 when no process runs at this moment. */
const kill = (): number => { const { pid } = nativeCore().state(); if (!pid) return 0; process.kill(pid, "SIGKILL"); return pid }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/**
 * The next process at once: the supervisor itself waits longer after each death (up to 30 s), which its own tests cover, so
 * each step here takes a new one.
 */
async function back(): Promise<void> {
  await stopNativeCore()
  setNativeCoreForTests(new NativeSupervisor())
  resetNativeHealth()
  await canvasCore("canvas.revision", { root: temp() })
}

const LOGIN = `frame #login Вход 390x844 col pad=56,16,24 gap=16 screen=screen:web/login
  text #h1 "Добро пожаловать" font="PT Sans"/700/28
  comp Button label="Войти" w=fill`
const call = (root: string, args: unknown, extra: Record<string, unknown> = {}, role: "task" | "orchestrator" = "orchestrator") =>
  runCanvasTool(args, { chatId: "crash-chat" } as never, role, {
    resolveRoot: () => ({ projectId: "p1", root, projectPath: "/project-main" }), enabled: true, sqlite: memoryKv(), gates: false, skill: false, fontEnv: null, browser: null, ...extra,
  } as never) as Promise<Record<string, any>> // eslint-disable-line @typescript-eslint/no-explicit-any

describe.skipIf(!process.env.GORA_CORE_BIN)("gora-core killed in the middle of canvas work", () => {
  const before = process.env.GORA_NATIVE
  beforeAll(() => { process.env.GORA_NATIVE = "on" })
  beforeEach(back)
  afterAll(async () => {
    process.env.GORA_NATIVE = before
    await stopNativeCore()
    setNativeCoreForTests(null)
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it("a tool call that is killed before it writes leaves the folder as it was, and says so", async () => {
    const root = temp()
    expect((await call(root, { action: "draw", scene: LOGIN })).ok).toBe(true)
    const was = files(root)
    writeFileSync(join(root, "a.png"), Buffer.from("89504e470d0a1a0a", "hex"))
    let killed = 0
    const answer = await call(root, { action: "draw", scene: "frame #pic P 390x844\n  rect abs 0,0 9x9 fill=img:a.png/cover" }, { locateImage: () => { killed = kill(); return { ok: false, message: "gone" } } })
    expect(killed).toBeGreaterThan(0)
    expect(answer.ok).toBe(false)
    expect(answer.error).toMatch(/canvas helper stopped during this call \(CRASHED\)/)
    expect(files(root)).toEqual(was)
    await back()
    expect((await call(root, { action: "tokens" })).ok).toBe(true)
    expect(nativeCore().state().pid).not.toBe(killed)
  })

  it("a call killed after its boards are written is not done a second time", async () => {
    const root = temp()
    const kv = memoryKv()
    // the claim of a new board is asked for after the board is written
    const sqlite = new Proxy(kv, { get: (target, key) => {
      if (key === "prepare") return (sql: string) => { if (/insert|update/i.test(sql)) kill(); return target.prepare(sql) }
      return Reflect.get(target, key) as unknown
    } })
    const answer = await call(root, { action: "draw", scene: LOGIN }, { sqlite }, "task")
    await back()
    const boards = (await readCanvas(root)).doc.boards.filter((b) => b.header.page !== "kit")
    console.log(`killed after the write: answer "${String(answer.error ?? "ok").slice(0, 90)}", ${boards.length} board(s) on disk`)
    expect(boards.length).toBe(1)
    expect((await readCanvas(root)).gaps).toEqual([])
  })

  it("a picture that was being drawn when the process died leaves no half file", async () => {
    const root = temp()
    await call(root, { action: "draw", scene: LOGIN })
    const was = files(root)
    const { canvasBrowser } = await import("../canvas-browser")
    const picture = canvasBrowser.picture
    ;(canvasBrowser as { picture: unknown }).picture = async (_b: unknown, _h: string, _v: unknown, work: (p: unknown) => Promise<unknown>) =>
      work({ evaluate: async () => { kill(); await sleep(100); return { boxes: {}, text: {} } }, resize: async () => {}, screenshot: async () => Buffer.alloc(0) })
    try {
      const answer = await call(root, { action: "shot", board: "login" }, { browser: { path: "/fake" } })
      console.log(`killed while drawing: ${JSON.stringify(answer).slice(0, 200)}`)
      expect(answer.ok).toBe(false)
    } finally { (canvasBrowser as { picture: unknown }).picture = picture }
    await back()
    expect(files(root)).toEqual(was)
    expect((await call(root, { action: "get", board: "login" })).ok).toBe(true)
  })

  it.skipIf(!existsSync(DATA))("placing hundreds of boards, killed at many moments: every file is whole, old or new", async () => {
    const root = temp()
    mkdirSync(join(root, ".gora"))
    cpSync(DATA, join(root, ".gora/design"), { recursive: true })
    const start = (await readCanvas(root)).doc.boards
    const count = start.length
    let interrupted = 0, finished = 0
    for (let round = 0; round < 24; round++) {
      const moves = start.filter((b) => b.header.page !== "v1").map((b, i) => ({ id: b.header.id, x: round * 1000 + i, y: -round }))
      const work = placeCanvasBoards(root, moves).then(() => { finished++ }, () => { interrupted++ })
      await sleep(round * 3)
      kill()
      await work
      await back()
      const now = await readCanvas(root)
      expect(now.gaps).toEqual([])
      expect(now.doc.boards.length).toBe(count)
      for (const b of now.doc.boards) expect([b.header.x, b.header.y].every(Number.isFinite)).toBe(true)
    }
    console.log(`placing: ${interrupted} rounds interrupted, ${finished} finished, ${count} boards whole after each`)
    const moves = start.map((b, i) => ({ id: b.header.id, x: i, y: 7 }))
    await placeCanvasBoards(root, moves)
    for (const b of (await readCanvas(root)).doc.boards) if (b.header.page !== "v1") expect(b.header.y).toBe(7)
    expect(files(root).filter((f) => /(^|\/)\.[^/]*\.tmp$/.test(f)).length).toBeLessThanOrEqual(interrupted)
  }, 300_000)

  it("an import killed at many moments leaves the old canvas or the new one", async () => {
    const root = temp()
    const frame = (i: number, name: string) => ({ id: `1:${i}`, type: "FRAME", name: `${name} ${i}`, absoluteBoundingBox: { x: i * 500, y: 0, width: 390, height: 844 }, children: Array.from({ length: 30 }, (_, k) => ({ id: `2:${i * 100 + k}`, type: "TEXT", name: "t", characters: "Текст ".repeat(20), absoluteBoundingBox: { x: i * 500, y: k * 20, width: 300, height: 18 } })) })
    const file = (name: string) => Buffer.from(JSON.stringify({ document: { id: "0:0", type: "DOCUMENT", children: [{ id: "0:1", type: "CANVAS", name: "Page", children: Array.from({ length: 60 }, (_, i) => frame(i + 10, name)) }] } }))
    const load = (name: string) => canvasCore("canvas.importJson", { root, replace: true, importedAt: "2026-01-01T00:00:00.000Z" }, { body: file(name) })
    await load("A")
    const seen: string[] = []
    for (let round = 0; round < 16; round++) {
      const name = round % 2 ? "A" : "B"
      const work = load(name).then(() => "done", () => "killed")
      await sleep(round * 4)
      kill()
      const how = await work
      await back()
      const boards = (await readCanvas(root)).doc.boards
      const names = new Set(boards.map((b) => b.header.name.split(" ")[0]))
      seen.push(`${how}:${boards.length}:${[...names].join("+")}`)
      // the swap is by renames: whole boards of one import, or the folder being exchanged at that instant
      expect([0, 60]).toContain(boards.length)
      expect(names.size).toBeLessThanOrEqual(1)
      if (boards.length === 0) await load("A")
    }
    console.log(`import: ${seen.join(" ")}`)
  }, 300_000)

  it.skipIf(!existsSync(FULL))("a full disk refuses the write and keeps what was there", async () => {
    const root = temp(FULL)
    expect((await call(root, { action: "draw", scene: LOGIN })).ok).toBe(true)
    const was = files(root)
    const board = readFileSync(join(root, ".gora/design", was.find((f) => f.endsWith(".login.jsonl"))!))
    await expect(writeCanvasMedia(root, Buffer.alloc(3 * 1024 * 1024, 1), "png")).rejects.toThrow()
    expect(files(root)).toEqual(was)
    writeFileSync(join(root, "filler"), Buffer.alloc(0))
    try { for (let i = 0; i < 1024; i++) writeFileSync(join(root, "filler"), Buffer.alloc(64 * 1024), { flag: "a" }) } catch { /* full now */ }
    const answer = await call(root, { action: "set", id: "h1", props: `"${"долго ".repeat(2000)}"` })
    expect(answer.ok).toBe(false)
    expect(files(root)).toEqual(was)
    expect(readFileSync(join(root, ".gora/design", was.find((f) => f.endsWith(".login.jsonl"))!))).toEqual(board)
    expect((await call(root, { action: "get", board: "login" })).ok).toBe(true)
  })
})
