/**
 * The canvas routers with the switch off and on, on copies of the same design folder: the same answers (but for `rev`), the same
 * pages for the browser and the same files. Needs `GORA_CORE_BIN` and a design folder with a canvas at `GORA_CANVAS_DATA`
 * (default `/data/sample-design`).
 */
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { memoryKv } from "../../../structure/__tests__/memory-kv"

const kv = memoryKv()
const project = { id: "p1", path: "" }
const drawn: string[] = []
vi.mock("../../../db", () => ({
  getSqlite: () => kv,
  isDatabaseOpen: () => false,
  getDatabase: () => ({ select: () => ({ from: () => ({ where: () => ({ get: () => project }) }) }) }),
  projects: { id: "id", path: "path" },
}))
vi.mock("drizzle-orm", async (orig) => ({ ...(await orig<typeof import("drizzle-orm")>()), eq: () => ({}) }))
vi.mock("../../../device-file-scope", () => ({ assertDevicePath: () => undefined }))
const sha = (x: string | Buffer): string => createHash("sha1").update(x).digest("hex")
vi.mock("../../../chat-files/screenshot-tool", async (orig) => ({
  ...(await orig<typeof import("../../../chat-files/screenshot-tool")>()),
  findBrowser: () => ({ executable: "/fake", libraryPaths: [] }),
  captureDetailed: async (o: { target: { html: string }; width: number; height: number }) => {
    drawn.push(`shot ${sha(o.target.html)} ${o.width}x${o.height}`)
    return { png: Buffer.from(`png ${sha(o.target.html)}`), evaluated: { boxes: {}, ran: false } }
  },
}))

import { canvasBrowser } from "../../../design/canvas-browser"
import { stopNativeCore } from "../../../native"
import { designRouter } from "../design"

const owner = () => designRouter.createCaller({ identity: { kind: "local-renderer", windowId: 1 }, getWindow: () => null } as never)
const DATA = process.env.GORA_CANVAS_DATA ?? "/data/sample-design"
const ready = !!process.env.GORA_CORE_BIN && existsSync(DATA)
const roots: string[] = []
const picture = canvasBrowser.picture

function copy(): string {
  const root = mkdtempSync(join(tmpdir(), "canvas-router-"))
  roots.push(root)
  mkdirSync(join(root, ".gora"), { recursive: true })
  cpSync(DATA, join(root, ".gora/design"), { recursive: true, preserveTimestamps: true })
  return root
}
const walk = (d: string, base = ""): string[] => readdirSync(join(d, base)).flatMap((f) => { const rel = base ? `${base}/${f}` : f; return statSync(join(d, rel)).isDirectory() ? walk(d, rel) : [rel] })
const files = (root: string): Record<string, string> => Object.fromEntries(walk(join(root, ".gora/design")).filter((f) => !f.startsWith("canvas-shots/")).sort().map((f) => [f, sha(readFileSync(join(root, ".gora/design", f)))]))
// `rev` names a state of one folder; a board's `key` is `<mtime>-<size>`, and the two copies are written at different moments
const text = (value: unknown): string => JSON.stringify(value, (key, v: unknown) => (key === "rev" ? undefined : v)).replace(/"\d{13}-(\d+)"/g, "\"T-$1\"")

/** The same call with the switch off and on; answers (or errors) and what the browser was asked, to be compared. */
async function both<T>(call: (mode: "off" | "on") => Promise<T>): Promise<{ off: string; on: string; drawnOff: string[]; drawnOn: string[]; value: T }> {
  const out: Record<string, string> = {}, pages: Record<string, string[]> = {}
  let value!: T
  for (const mode of ["off", "on"] as const) {
    process.env.GORA_NATIVE = mode
    drawn.length = 0
    try { value = await call(mode); out[mode] = text(value) } catch (error) { out[mode] = `error ${(error as { code?: string }).code}: ${(error as Error).message}` }
    pages[mode] = [...drawn].sort()
  }
  return { off: out.off!, on: out.on!, drawnOff: pages.off!, drawnOn: pages.on!, value }
}
const same = async <T>(call: (mode: "off" | "on") => Promise<T>): Promise<T> => {
  const r = await both(call)
  expect(r.on === r.off ? "same" : firstDifference(r.off, r.on)).toBe("same")
  // nothing asked of the browser with the switch on: the page was byte for byte the one just drawn (pictures are kept by page)
  expect(r.drawnOn.length ? r.drawnOn : r.drawnOff).toEqual(r.drawnOff)
  return r.value
}
const firstDifference = (a: string, b: string): string => { let at = 0; while (at < a.length && a[at] === b[at]) at++; return `differ at ${at} of ${a.length}/${b.length}: off ${a.slice(Math.max(0, at - 100), at + 100)} | on ${b.slice(Math.max(0, at - 100), at + 100)}` }

const at = (root: string) => { project.path = root }

describe.skipIf(!ready)("the canvas routers through gora-core", () => {
  let read = ""
  const before = process.env.GORA_NATIVE
  beforeAll(() => {
    read = copy()
    ;(canvasBrowser as { picture: unknown }).picture = async (_b: unknown, html: string, v: { width: number; height: number; scale: number }, work: (p: unknown) => Promise<unknown>) => {
      drawn.push(`picture ${sha(html)} ${v.width}x${v.height}@${v.scale}`)
      let height = v.height === 6000 ? 1234 : v.height
      return work({
        evaluate: async () => ({ boxes: {}, text: {} }),
        resize: async (h: number) => { height = h },
        screenshot: async (band?: { top: number; height: number }) => Buffer.from(`${sha(html)} ${v.width}x${height}@${v.scale} ${band ? `${band.top}+${band.height}` : ""}`),
      })
    }
  })
  afterAll(async () => {
    process.env.GORA_NATIVE = before
    ;(canvasBrowser as { picture: unknown }).picture = picture
    await stopNativeCore()
    for (const root of roots) rmSync(root, { recursive: true, force: true })
  })

  it("answers the reads the same", async () => {
    at(read)
    await same(() => owner().canvasRev({ projectId: "p1" }))
    const doc = await same(() => owner().canvasDoc({ projectId: "p1" }))
    const known = Object.fromEntries(doc.boards.filter((_, i) => i % 3 !== 0).map((b) => [b.path, b.key]))
    await same(() => owner().canvasDoc({ projectId: "p1", known }))
    const list = await same(() => owner().canvasBoards({ projectId: "p1" }))
    const refs = [...new Set(doc.boards.flatMap((b) => [...b.text.matchAll(/"(media\/[^"]+)"/g)].map((m) => m[1]!)))].slice(0, 400)
    await same(() => owner().canvasMedia({ projectId: "p1", refs: [...refs, "media/none.png", "../x"] }))
    console.log(`boards ${doc.boards.length}, media refs ${refs.length}, listed ${list.boards.length}`)
  }, 600_000)

  it("builds the same pages for the pictures of boards", async () => {
    // pictures are kept by folder: each mode has its own copy, so neither is answered from what the other drew
    const own = { off: read, on: copy() }
    const view = <T>(call: () => Promise<T>) => same((mode) => { at(own[mode]); return call() })
    at(read)
    process.env.GORA_NATIVE = "off"
    const { boards } = await owner().canvasBoards({ projectId: "p1" })
    const some = boards.filter((_, i) => i % Math.max(1, Math.floor(boards.length / 12)) === 0).slice(0, 14)
    for (const [i, b] of some.entries()) {
      // another theme and size per mode would be answered from the kept pictures: each call below is one cache key per mode
      const theme = i % 2 ? "dark" as const : "light" as const
      await view(() => owner().canvasView({ projectId: "p1", id: b.id, theme, maxWidth: 400 + i }))
      await view(() => owner().canvasView({ projectId: "p1", id: b.id, theme, maxWidth: 300 + i, maxHeight: 200, fit: "top" }))
      await view(() => owner().canvasView({ projectId: "p1", id: b.id, theme, maxWidth: 200 + i, maxHeight: 300, fit: "slice", top: 0 }))
      await view(() => owner().canvasShot({ projectId: "p1", id: b.id, theme }))
    }
    await view(() => owner().canvasView({ projectId: "p1", id: "no-such-board" }))
    await view(() => owner().canvasShot({ projectId: "p1", id: "no-such-board" }))
    await view(() => owner().canvasView({ projectId: "p1", id: some[0]!.id, maxWidth: 222, maxHeight: 300, fit: "slice", top: 7 }))
  }, 600_000)

  it("writes the same files", async () => {
    const roots2 = { off: copy(), on: copy() }
    const run = <T>(call: () => Promise<T>) => same((mode) => { at(roots2[mode]); return call() })
    at(roots2.off)
    process.env.GORA_NATIVE = "off"
    const doc = await owner().canvasDoc({ projectId: "p1" })
    const sameFiles = () => expect(files(roots2.on)).toEqual(files(roots2.off))
    const board = doc.boards.find((b) => !b.v1)!
    const page = board.path.split("/")[2]!
    const lines = board.text.split("\n")
    const header = JSON.parse(lines[0]!) as Record<string, unknown>
    const saved = [JSON.stringify({ ...header, name: `${String(header.name)} — изменено 😀` }), ...lines.slice(1)].join("\n")
    await run(() => owner().canvasBoardSave({ projectId: "p1", page, id: board.id, text: saved }))
    sameFiles()
    await run(() => owner().canvasBoardSave({ projectId: "p1", page, id: board.id, text: "not a board" }))
    await run(() => owner().canvasBoardSave({ projectId: "p1", page, id: "other", text: saved }))
    await run(() => owner().canvasBoardSave({ projectId: "p1", page: "nowhere", id: board.id, text: saved }))
    const moves = doc.boards.slice(0, 40).map((b, i) => ({ id: b.id, x: i * 37.5, y: i % 3 ? -i : i * 1000, ...(i % 4 === 0 ? { section: i % 8 ? null : "Раздел" } : {}) }))
    const placed = await run(() => owner().canvasPlace({ projectId: "p1", moves: [...moves, { id: "gone", x: 0, y: 0 }] }))
    expect(placed.moved).toBeGreaterThan(0)
    sameFiles()
    await run(() => owner().canvasLinksSync({ projectId: "p1" }))
    sameFiles()
    const figma = JSON.stringify({ name: "F", document: { id: "0:0", type: "DOCUMENT", children: [{ id: "0:1", type: "CANVAS", name: "Page", children: [
      { id: "1:2", type: "FRAME", name: "Hero", absoluteBoundingBox: { x: 0, y: 0, width: 390, height: 844 }, fills: [{ type: "SOLID", color: { r: 1, g: 0, b: 0, a: 1 } }], children: [
        { id: "1:3", type: "TEXT", name: "Title", characters: "Привет \ud83d\ude00", absoluteBoundingBox: { x: 16, y: 16, width: 200, height: 30 }, style: { fontFamily: "Inter", fontWeight: 700, fontSize: 24 } },
      ] },
    ] }] } })
    // the canvas has boards: refused without `replace`
    await run(() => owner().canvasImportJson({ projectId: "p1", json: figma }))
    await run(() => owner().canvasImportJson({ projectId: "p1", json: "{not json", replace: true }))
    await run(() => owner().canvasImportJson({ projectId: "p1", json: "{\"a\":1}", replace: true }))
    await run(() => owner().canvasImportJson({ projectId: "p1", json: "{\"document\":{\"type\":\"DOCUMENT\",\"children\":[]}}", replace: true }))
    sameFiles()
    // the importing moment is a part of the file: one clock for both
    vi.useFakeTimers({ toFake: ["Date"], now: 1_766_000_000_000 })
    try { await run(() => owner().canvasImportJson({ projectId: "p1", json: figma, fileKey: "K1", replace: true })) } finally { vi.useRealTimers() }
    sameFiles()
    await run(() => owner().canvasDoc({ projectId: "p1" }))
  }, 600_000)
})
