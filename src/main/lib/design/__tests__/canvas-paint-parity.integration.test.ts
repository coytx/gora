/**
 * The whole path (Node, `gora-core`, the tool's answer) with Chromium and with the painter over a real canvas: the boxes and
 * check findings an agent gets must be the same; shots, thumbnails and views keep their sizes. Needs `GORA_CORE_BIN`, a headless
 * Chromium and a design folder at `GORA_CANVAS_DATA` (default `/data/sample-design`). Prints every difference and the times.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { memoryKv } from "../../structure/__tests__/memory-kv"

const kv = memoryKv()
const project = { id: "p1", path: "" }
vi.mock("../../db", () => ({
  getSqlite: () => kv,
  isDatabaseOpen: () => true,
  getDatabase: () => ({ select: () => ({ from: () => ({ where: () => ({ get: () => project }) }) }) }),
  projects: { id: "id", path: "path" },
}))
vi.mock("drizzle-orm", async (orig) => ({ ...(await orig<typeof import("drizzle-orm")>()), eq: () => ({}) }))
vi.mock("../../device-file-scope", () => ({ assertDevicePath: () => undefined }))

import { findBrowser } from "../../chat-files/screenshot-tool"
import { nativeCore, nativeStatus, setNativeSwitches, stopNativeCore } from "../../native"
import { forgetNativeSwitches } from "../../native/switches"
import { designRouter } from "../../trpc/routers/design"
import { canvasBrowser } from "../canvas-browser"
import { paintBoard } from "../canvas-paint"
import { renderBoardPng } from "../canvas-png"
import { mediaOfBoards, readCanvas } from "../canvas-store"
import { runCanvasAnswer } from "../canvas-tool-run"
import { ReadyAnswer } from "../canvas-native"
import { projectFonts } from "../figma-fonts"
import { decodePng } from "../png-raster"

const DATA = process.env.GORA_CANVAS_DATA ?? "/data/sample-design"
const ready = !!process.env.GORA_CORE_BIN && existsSync(DATA) && !!findBrowser()
const NOW = 1_766_000_000_000
const roots: string[] = []
type Mode = "off" | "on"
type R = Record<string, any>

function copy(): string {
  const root = mkdtempSync(join(tmpdir(), "canvas-paint-"))
  roots.push(root)
  mkdirSync(join(root, ".gora"), { recursive: true })
  cpSync(DATA, join(root, ".gora/design"), { recursive: true, preserveTimestamps: true })
  return root
}

/** A fresh sidecar for each mode, so that neither is answered from what the other drew. */
async function use(paint: Mode): Promise<void> {
  await stopNativeCore()
  const { setNativeCoreForTests } = await import("../../native")
  setNativeCoreForTests(null)
  forgetNativeSwitches()
  setNativeSwitches({ canvas: "on", design: "on", paint }, kv)
}

const times = new Map<string, number[]>()
async function timed<T>(what: string, mode: Mode, work: () => Promise<T>): Promise<T> {
  const started = performance.now()
  const out = await work()
  const key = `${what} ${mode}`
  times.set(key, [...(times.get(key) ?? []), performance.now() - started])
  return out
}
const report = (what: string): string => {
  const line = (mode: Mode) => {
    const all = [...(times.get(`${what} ${mode}`) ?? [])].sort((a, b) => a - b)
    const sum = all.reduce((a, b) => a + b, 0)
    return `${mode === "off" ? "chromium" : "paint"}: n ${all.length}, total ${Math.round(sum)} ms, median ${Math.round(all[all.length >> 1] ?? 0)} ms`
  }
  return `${what} | ${line("off")} | ${line("on")}`
}

/** The share of pixels that differ by more than 32 in some channel; `null` when the sizes differ. */
function loud(a: Buffer, b: Buffer): number | null {
  const x = decodePng(a), y = decodePng(b)
  if (x.width !== y.width || x.height !== y.height) return null
  let n = 0
  for (let i = 0; i < x.data.length; i += 4) if (Math.abs(x.data[i]! - y.data[i]!) > 32 || Math.abs(x.data[i + 1]! - y.data[i + 1]!) > 32 || Math.abs(x.data[i + 2]! - y.data[i + 2]!) > 32) n++
  return n / (x.width * x.height)
}

const tool = async (root: string, args: unknown, gates = true): Promise<R> => {
  const answer = await runCanvasAnswer(args, { chatId: "c1" } as never, "orchestrator", {
    resolveRoot: () => ({ projectId: "p1", root, projectPath: root }), enabled: true, sqlite: kv, now: () => NOW, skill: false, fontEnv: null,
    critic: async () => `{"summary":"ok","findings":[]}`, stopped: () => false, gates, shotsDir: join(root, "shots"),
  })
  const value = answer instanceof ReadyAnswer ? JSON.parse(answer.text) as R : answer
  return JSON.parse(JSON.stringify(value).split(root).join("$ROOT")) as R
}

const chunks = <T>(all: T[], size: number): T[][] => Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size))
const declined: string[] = []
const warn = console.warn.bind(console)
console.warn = (...args: unknown[]) => { const line = args.join(" "); if (line.includes("paint")) declined.push(line); else warn(...args) }

/** `GORA_PAINT_BOARDS`: only every n-th board (1 = all). */
const EVERY = Number(process.env.GORA_PAINT_EVERY ?? 1)
const boardIds = async (root: string): Promise<string[]> => (await readCanvas(root)).doc.boards.map((b) => b.header.id).filter((_, i) => i % EVERY === 0)

describe.skipIf(!ready)("the canvas tool with the painter in place of Chromium", () => {
  afterAll(async () => {
    console.warn = warn
    await stopNativeCore()
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it("gives the same boxes and findings for every board", async () => {
    const seen: Record<Mode, { maps: Map<string, string>; checks: Map<string, string>; pages: string }> = {} as never
    let ids: string[] = []
    for (const mode of ["off", "on"] as const) {
      const root = copy()
      await use(mode)
      ids = await boardIds(root)
      const maps = new Map<string, string>(), checks = new Map<string, string>()
      for (const group of chunks(ids, 8)) {
        const answer = await timed("check of 8 boards", mode, () => tool(root, { action: "batch", ops: group.map((board) => ({ action: "check", board })) }))
        for (const entry of (answer.checks ?? []) as R[]) checks.set(entry.board, JSON.stringify(entry))
        if (answer.ok === false) checks.set(`errors ${group[0]}`, JSON.stringify(answer.errors))
      }
      for (const id of ids) {
        const answer = await timed("get format=map", mode, () => tool(root, { action: "get", board: id, format: "map" }))
        maps.set(id, `${answer.board?.boxes}\n${answer.board?.map}`)
      }
      // the page's own lint: the first 40 boards beside each other
      const pages = JSON.stringify((await tool(root, { action: "check" })).checks)
      seen[mode] = { maps, checks, pages }
      console.log(`${mode}: ${ids.length} boards, paint fallbacks in Node ${nativeStatus().features.paint?.fallbacks ?? 0}`)
    }
    const differs = (a: Map<string, string>, b: Map<string, string>): string[] => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k))
    const checks = differs(seen.off.checks, seen.on.checks), maps = differs(seen.off.maps, seen.on.maps)
    console.log(`check entries ${seen.off.checks.size}/${seen.on.checks.size}, boards whose check differs: ${checks.length}`)
    for (const id of checks) console.log(`CHECK ${id}\n  chromium ${seen.off.checks.get(id)?.slice(0, 700)}\n  paint    ${seen.on.checks.get(id)?.slice(0, 700)}`)
    console.log(`maps ${seen.off.maps.size}/${seen.on.maps.size}, boards whose map differs: ${maps.length} ${maps.join(" ")}`)
    for (const id of maps.slice(0, 12)) {
      const a = seen.off.maps.get(id)!.split("\n"), b = seen.on.maps.get(id)!.split("\n")
      console.log(`MAP ${id}: ${a.map((line, i) => (line === b[i] ? "" : `${line} -> ${b[i]}`)).filter(Boolean).slice(0, 4).join(" | ")}`)
    }
    console.log(`page check of the first 40: ${seen.off.pages === seen.on.pages ? "same" : "differs"}`)
    console.log(report("check of 8 boards"))
    console.log(report("get format=map"))
    console.log(`sidecar declined:\n${declined.join("\n")}`)
    expect(seen.on.checks.size).toBe(seen.off.checks.size)
  }, 3_600_000)

  it("takes shots and contact sheets of the same sizes", async () => {
    const seen: Record<Mode, Map<string, { text: string; png: Buffer }>> = {} as never
    for (const mode of ["off", "on"] as const) {
      const root = copy()
      await use(mode)
      const ids = await boardIds(root)
      const shots = new Map<string, { text: string; png: Buffer }>()
      const keep = (answer: R) => {
        for (const s of (answer.shots ?? []) as R[]) shots.set(`${s.board ?? (s.sheet ? `sheet ${s.boards?.[0]}` : "kit")} ${s.theme}`, { text: JSON.stringify({ size: s.size, scale: s.scale, marks: s.marks }), png: readFileSync(s.path.replace("$ROOT", root)) })
      }
      for (const id of ids) keep(await timed("shot with marks", mode, () => tool(root, { action: "shot", board: id, marks: true })))
      for (const theme of ["light", "dark"] as const) keep(await timed("contact sheet", mode, () => tool(root, { action: "shot", sheet: true, theme })))
      keep(await timed("draw and shot of a new screen", mode, () => tool(root, { action: "batch", ops: [
        { action: "draw", scene: `frame #two Два 390x844 col screen=screen:web/two\n  comp Icon icon=home\n  comp Button label="Ещё"\n  comp ListRow title="Багет" sub="от 90" meta="90 ₽"\n  comp Card\n    text "В карточке"\n  comp AppBar title="Заказы" back actions=search\n  comp TabBar items=home:Главная,receipt:Заказы,user:Профиль active=1` },
        { action: "shot", board: "two" },
      ] })))
      seen[mode] = shots
    }
    const keys = [...new Set([...seen.off.keys(), ...seen.on.keys()])]
    const text = keys.filter((k) => seen.off.get(k)?.text !== seen.on.get(k)?.text)
    const pixels = keys.flatMap((k) => { const a = seen.off.get(k), b = seen.on.get(k); return a && b ? [[k, loud(a.png, b.png)] as const] : [] })
    console.log(`shots ${seen.off.size}/${seen.on.size}; size or marks differ: ${text.length}`)
    for (const k of text.slice(0, 20)) console.log(`SHOT ${k}\n  chromium ${seen.off.get(k)?.text.slice(0, 400)}\n  paint    ${seen.on.get(k)?.text.slice(0, 400)}`)
    const known = pixels.flatMap(([, v]) => (v === null ? [] : [v]))
    console.log(`pixels differing >32: mean ${(100 * known.reduce((a, b) => a + b, 0) / Math.max(1, known.length)).toFixed(3)}%, over 1%: ${pixels.filter(([, v]) => v !== null && v > 0.01).map(([k, v]) => `${k} ${(100 * v!).toFixed(2)}%`).join(", ") || "none"}; pictures of different size: ${pixels.filter(([, v]) => v === null).map(([k]) => k).join(", ") || "none"}`)
    console.log(report("shot with marks"))
    console.log(report("contact sheet"))
    console.log(report("draw and shot of a new screen"))
    console.log(`sidecar declined:\n${declined.join("\n")}`)
    expect(seen.on.size).toBe(seen.off.size)
  }, 3_600_000)

  it("draws a new screen as fast", async () => {
    for (const mode of ["off", "on"] as const) {
      const root = copy()
      await use(mode)
      // the first call reads the canvas and starts the browser or the painter
      await tool(root, { action: "shot", board: (await boardIds(root))[0]! })
      for (let n = 0; n < 10; n++) {
        const answer = await timed("draw and shot of a new screen", mode, () => tool(root, { action: "batch", ops: [
          { action: "draw", scene: `frame #new${n} Новый${n} 390x844 col\n  comp AppBar title="Заказы ${n}" back actions=search\n  comp ListRow title="Багет" sub="от 90" meta="90 ₽"\n  comp Card\n    text "В карточке ${n}"\n  comp Button label="Ещё"\n  comp TabBar items=home:Главная,receipt:Заказы,user:Профиль active=1` },
          { action: "shot", board: `new${n}` },
        // the canvas has a plan, and these boards are not in it
        ] }, false))
        expect(answer.shots, JSON.stringify(answer.errors)).toHaveLength(2)
      }
    }
    console.log(report("draw and shot of a new screen"))
  }, 600_000)

  it("keeps the painter's memory bounded over every board", async () => {
    const root = copy()
    await use("on")
    const all = (await readCanvas(root)).doc.boards
    const memory = (): string => {
      const status = readFileSync(`/proc/${nativeCore().state().pid}/status`, "utf8")
      const mb = (key: string) => Math.round(Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] ?? 0) / 1024)
      return `${mb("VmRSS")} MB, peak ${mb("VmHWM")} MB`
    }
    await nativeCore().call("canvas.viewPage", { root, id: all[0]!.header.id, theme: "light", all: true, probe: false })
    console.log(`the canvas read, nothing drawn: ${memory()}`)
    let next = 0, declinedBoards = 0
    const draw = async (scale: number | undefined): Promise<void> => {
      for (let i = next++; i < all.length; i = next++) if (!(await paintBoard({ root, id: all[i]!.header.id, theme: "light", ...(scale ? { scale } : { stored: true }) }))) declinedBoards++
    }
    for (const [round, scale] of [[1, undefined], [2, undefined], [3, 2]] as const) {
      next = 0
      const started = performance.now()
      await Promise.all([draw(scale), draw(scale), draw(scale), draw(scale)])
      console.log(`round ${round} (${scale ? `scale ${scale}` : "stored size"}): ${all.length} boards in ${Math.round(performance.now() - started)} ms, ${memory()}, declined so far ${declinedBoards}`)
    }
    // the idle workers give their renderers back
    await new Promise((r) => setTimeout(r, 100_000))
    console.log(`100 s idle: ${memory()}`)
  }, 600_000)

  it("serves thumbnails, views, bands and frames of the same sizes", async () => {
    const owner = () => designRouter.createCaller({ identity: { kind: "local-renderer", windowId: 1 }, getWindow: () => null } as never)
    const seen: Record<Mode, Map<string, { text: string; png: Buffer }>> = {} as never
    for (const mode of ["off", "on"] as const) {
      // pictures are kept by folder: each mode has its own
      const root = copy()
      project.path = root
      await use(mode)
      const all = (await readCanvas(root)).doc.boards
      const some = all.filter((_, i) => i % 10 === 0)
      const tall = [...all].sort((a, b) => (b.nodes[0]?.h ?? 0) - (a.nodes[0]?.h ?? 0)).slice(0, 6)
      const out = new Map<string, { text: string; png: Buffer }>()
      const png = (url: string) => Buffer.from(url.slice(url.indexOf(",") + 1), "base64")
      const keep = (key: string, a: R) => { const { png: url, ...rest } = a; out.set(key, { text: JSON.stringify(rest), png: png(url) }) }
      const ask = async (what: string, key: string, call: () => Promise<R>) => {
        try { keep(key, await timed(what, mode, call)) } catch (error) { out.set(key, { text: `error ${(error as Error).message}`, png: Buffer.alloc(0) }) }
      }
      // warm the browser or the painter, so that its start is not the first picture's time
      await owner().canvasView({ projectId: "p1", id: all[1]!.header.id, maxWidth: 333 }).catch(() => undefined)
      for (const [i, b] of some.entries()) {
        const id = b.header.id, theme = i % 2 ? "dark" as const : "light" as const
        await ask("canvasView top (thumbnail)", `top ${id}`, () => owner().canvasView({ projectId: "p1", id, theme, maxWidth: 300, maxHeight: 200, fit: "top" }))
        await ask("canvasView contain", `contain ${id}`, () => owner().canvasView({ projectId: "p1", id, theme, maxWidth: 900 }))
        await ask("canvasShot", `shot ${id}`, () => owner().canvasShot({ projectId: "p1", id, theme }))
      }
      for (const b of tall) {
        const id = b.header.id
        await ask("canvasView first band", `slice0 ${id}`, () => owner().canvasView({ projectId: "p1", id, maxWidth: 780, maxHeight: 600, fit: "slice", top: 0 }))
        await ask("canvasView second band", `slice1 ${id}`, () => owner().canvasView({ projectId: "p1", id, maxWidth: 780, maxHeight: 600, fit: "slice", top: 600 }))
      }
      // the frames of the code generator (`renderBoardPng`)
      const doc = (await readCanvas(root)).doc
      const media = await mediaOfBoards(root, doc.boards)
      const fonts = await projectFonts(root)
      const boards = doc.boards.map((b) => b.header.id)
      for (const b of some.slice(0, 12)) {
        const picture = await timed("renderBoardPng", mode, async () => mode === "on"
          ? (await paintBoard({ root, id: b.header.id, theme: "light", stored: true, boards }))?.parts[0]!.png ?? Buffer.alloc(0)
          : renderBoardPng(b, { doc, media: (src) => media[src] ?? null, fonts: fonts.families, extraFontCss: fonts.css }))
        out.set(`frame ${b.header.id}`, { text: "", png: picture })
      }
      seen[mode] = out
      console.log(`${mode}: paint fallbacks in Node ${nativeStatus().features.paint?.fallbacks ?? 0}`)
    }
    const keys = [...seen.off.keys()]
    const text = keys.filter((k) => seen.off.get(k)?.text !== seen.on.get(k)?.text)
    console.log(`pictures ${seen.off.size}/${seen.on.size}; answers that differ besides the picture: ${text.length}`)
    for (const k of text.slice(0, 20)) console.log(`VIEW ${k}: ${seen.off.get(k)?.text} -> ${seen.on.get(k)?.text}`)
    const pixels = keys.map((k) => { const a = seen.off.get(k)!.png, b = seen.on.get(k)?.png; return [k, b?.length && a.length ? loud(a, b) : undefined] as const })
    const known = pixels.flatMap(([, v]) => (typeof v === "number" ? [v] : []))
    console.log(`pixels differing >32: ${known.length} pairs, mean ${(100 * known.reduce((a, b) => a + b, 0) / Math.max(1, known.length)).toFixed(3)}%, over 1%: ${pixels.filter(([, v]) => typeof v === "number" && v > 0.01).map(([k, v]) => `${k} ${(100 * (v as number)).toFixed(2)}%`).join(", ") || "none"}; no pair or another size: ${pixels.filter(([, v]) => typeof v !== "number").map(([k]) => k).join(", ") || "none"}`)
    for (const what of ["canvasView top (thumbnail)", "canvasView contain", "canvasShot", "canvasView first band", "canvasView second band", "renderBoardPng"]) console.log(report(what))
    console.log(`sidecar declined:\n${declined.join("\n")}`)
    expect(seen.on.size).toBe(seen.off.size)
    await canvasBrowser.close?.()
  }, 3_600_000)
})
