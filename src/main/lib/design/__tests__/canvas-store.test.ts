import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { fixtureImagePng, loadFixtures } from "../../../../shared/design-canvas/__tests__/fixtures"
import { sampleFrameTexts } from "../../../../shared/design-canvas/__tests__/sample-frames"
import { CANVAS_LIMITS, boardFileName, parseBoard, serializeBoard } from "../../../../shared/design-canvas/format"
import { canvasRevision, deleteCanvasBoard, mediaOfBoards, mediaOfRefs, placeCanvasBoards, readCanvas, readCanvasMedia, readCanvasShared, readCanvasVariables, writeCanvasBoard, writeCanvasDocument, writeCanvasMedia, writeParsedBoard } from "../canvas-store"
import { emptyDocument, type Board } from "../../../../shared/design-canvas/model"
import { DesignStoreError } from "../store"

let root = ""
const fx = loadFixtures()
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "gora-canvas-")) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
const canvas = (...p: string[]) => join(root, ".gora", "design", "canvas", ...p)

describe("canvas store: the document on disk", () => {
  it("writes the document and reads it back identical, file by file", async () => {
    const r = await writeCanvasDocument(root, fx.doc)
    expect(r.boards).toBe(6)
    expect((await readdir(canvas("pages", "ekrany"))).length).toBe(5)
    expect((await readdir(canvas("pages", "komponenty"))).length).toBe(1)
    const back = await readCanvas(root)
    expect(back.gaps).toEqual([])
    expect(back.doc.boards.map((b) => serializeBoard(b)).sort()).toEqual(fx.doc.boards.map((b) => serializeBoard(b)).sort())
    expect(back.doc.index.pages.map((p) => p.dir)).toEqual(["ekrany", "komponenty"])
    expect(back.doc.variables.collections.map((c) => c.name)).toEqual(["Theme"])
    expect(back.doc.components["5:11"]).toMatchObject({ componentSetId: "5:10" })
    expect(back.files.every((f) => f.errors.length === 0 && f.warnings.length === 0 && !f.v1)).toBe(true)
  })

  it("an unchanged board is not parsed again, and each reader still gets its own copy", async () => {
    await writeCanvasDocument(root, fx.doc)
    const first = await readCanvas(root)
    const kept = serializeBoard(first.doc.boards[0]!)
    // what one reader does to its copy is not seen by the next
    first.doc.boards[0]!.header.name = "changed by a reader"
    first.doc.boards[0]!.nodes.length = 0
    const second = await readCanvas(root)
    expect(second.doc.boards[0]).not.toBe(first.doc.boards[0])
    expect(serializeBoard(second.doc.boards[0]!)).toBe(kept)
    // the polled reading shares the kept boards and sees a write at once
    const shared = await readCanvasShared(root)
    expect(shared.loaded.doc.boards.map((b) => serializeBoard(b)).sort()).toEqual(fx.doc.boards.map((b) => serializeBoard(b)).sort())
    const b = fx.board("2:1")
    await writeParsedBoard(root, "ekrany", { ...b, header: { ...b.header, name: "Renamed" } })
    expect((await readCanvas(root)).doc.boards.find((x) => x.header.id === "2:1")?.header.name).toBe("Renamed")
    expect((await readCanvasShared(root)).loaded.doc.boards.find((x) => x.header.id === "2:1")?.header.name).toBe("Renamed")
    expect((await readCanvasVariables(root))?.collections.map((c) => c.name)).toEqual(["Theme"])
  })

  it("a second write changes no bytes", async () => {
    await writeCanvasDocument(root, fx.doc)
    const snapshot = async () => Object.fromEntries(await Promise.all((await readdir(canvas("pages", "ekrany"))).map(async (f) => [f, await readFile(canvas("pages", "ekrany", f), "utf8")])))
    const a = await snapshot()
    const idx = await readFile(canvas("index.json"), "utf8")
    await writeCanvasDocument(root, (await readCanvas(root)).doc)
    expect(await snapshot()).toEqual(a)
    expect(await readFile(canvas("index.json"), "utf8")).toBe(idx)
  })

  it("placing boards rewrites their header line only, answers with the new keys, and skips what is gone", async () => {
    await writeCanvasDocument(root, fx.doc)
    const before = await readCanvas(root)
    const fileOf = (id: string) => before.files.find((f) => f.id === id)!
    const text = async (id: string) => (await readFile(join(root, ".gora", "design", fileOf(id).path), "utf8")).split("\n")
    const old = await text("1:1")
    const done = await placeCanvasBoards(root, [{ id: "1:1", x: 40, y: -7, section: "Главная" }, { id: "gone", x: 1, y: 1 }])
    expect(done.moved).toBe(1)
    const now = await text("1:1")
    expect(now.slice(1)).toEqual(old.slice(1))
    expect(JSON.parse(now[0]!)).toMatchObject({ x: 40, y: -7, section: "Главная" })
    const after = await readCanvas(root)
    expect(after.doc.boards.find((b) => b.header.id === "1:1")!.header).toMatchObject({ x: 40, y: -7, section: "Главная" })
    expect(done.keys).toEqual({ [fileOf("1:1").path]: after.files.find((f) => f.id === "1:1")!.key })
    expect(done.rev).toBe((await canvasRevision(root)).rev)
    // the same place again writes nothing; null takes the board out of its section
    expect((await placeCanvasBoards(root, [{ id: "1:1", x: 40, y: -7 }])).moved).toBe(0)
    await placeCanvasBoards(root, [{ id: "1:1", x: 40, y: -7, section: null }])
    expect((await readCanvas(root)).doc.boards.find((b) => b.header.id === "1:1")!.header.section).toBeUndefined()
  })

  it("renaming a board leaves one file, not two", async () => {
    await writeCanvasDocument(root, fx.doc)
    const b = fx.board("2:1")
    await writeParsedBoard(root, "ekrany", { ...b, header: { ...b.header, name: "Renamed" } })
    const files = (await readdir(canvas("pages", "ekrany"))).filter((f) => f.includes("2-1"))
    expect(files).toEqual([boardFileName({ id: "2:1", name: "Renamed" })])
  })

  it("refuses board text with errors, listing every one, and writes nothing", async () => {
    const bad = ['{"v":2,"kind":"board","id":"1:1","name":"B","page":"p","x":0,"y":0}', '{"id":"1:1","type":"FRAME","name":"B","w":"x","layoutMode":"NOPE"}', "{oops", '{"id":"a b","type":"TEXT","name":"x"}'].join("\n")
    const err = await writeCanvasBoard(root, "ekrany", bad).catch((e) => e as DesignStoreError)
    expect(err).toBeInstanceOf(DesignStoreError)
    expect((err as DesignStoreError).code).toBe("INVALID")
    expect((err as DesignStoreError).message.split("\n").length).toBeGreaterThanOrEqual(4)
    await expect(readdir(canvas("pages"))).rejects.toThrow()
    await expect(writeCanvasBoard(root, "../evil", serializeBoard(fx.board("1:1")))).rejects.toMatchObject({ code: "UNSAFE" })
    await expect(writeCanvasBoard(root, "ekrany", serializeBoard(fx.board("1:1")), "9:9")).rejects.toMatchObject({ code: "INVALID" })
  })

  it("refuses a board over the size cap", async () => {
    const b = fx.board("1:1")
    const big = { ...b, nodes: [...b.nodes, { id: "t", type: "TEXT" as const, name: "t", p: "1:1", characters: "x".repeat(CANVAS_LIMITS.fileBytes) }] }
    await expect(writeParsedBoard(root, "ekrany", big)).rejects.toMatchObject({ code: "LIMIT" })
  })

  it("a symbolic link is not followed: a linked board file is a gap, a linked canvas folder is refused", async () => {
    await writeCanvasDocument(root, fx.doc)
    const outside = join(root, "outside.jsonl")
    await writeFile(outside, serializeBoard(fx.board("1:1")))
    await symlink(outside, canvas("pages", "ekrany", "evil.9-9.jsonl"))
    const back = await readCanvas(root)
    expect(back.doc.boards.some((b) => b.header.id === "9:9")).toBe(false)
    expect(back.gaps.some((g) => g.path.endsWith("evil.9-9.jsonl"))).toBe(true)
    await rm(canvas(), { recursive: true })
    await mkdir(join(root, "elsewhere"), { recursive: true })
    await symlink(join(root, "elsewhere"), canvas())
    await expect(readCanvas(root)).rejects.toMatchObject({ code: "UNSAFE" })
  })

  it("a bad board file is a gap and the rest loads", async () => {
    await writeCanvasDocument(root, fx.doc)
    await writeFile(canvas("pages", "ekrany", "junk.7-7.jsonl"), "not a board\n")
    const back = await readCanvas(root)
    expect(back.doc.boards.length).toBe(6)
    expect(back.gaps.some((g) => g.path.includes("junk"))).toBe(true)
  })

  it("v1 frames on disk are read and shown as boards of the page v1", async () => {
    for (const f of sampleFrameTexts()) {
      await mkdir(join(root, ".gora", "design", f.path.split("/").slice(0, -1).join("/")), { recursive: true })
      await writeFile(join(root, ".gora", "design", f.path), f.text)
    }
    const back = await readCanvas(root)
    expect(back.doc.boards.length).toBe(3)
    expect(back.doc.boards.every((b) => b.header.page === "v1" && b.header.screen?.startsWith("screen:"))).toBe(true)
    expect(back.files.every((f) => f.v1)).toBe(true)
    expect(back.doc.index.pages.some((p) => p.id === "v1")).toBe(true)
    expect(back.doc.boards.every((b) => parseBoard(serializeBoard(b)).errors.length === 0)).toBe(true)
  })

  it("deletes a board file", async () => {
    await writeCanvasDocument(root, fx.doc)
    expect(await deleteCanvasBoard(root, "ekrany", fx.board("1:1").header)).toBe(true)
    expect(await deleteCanvasBoard(root, "ekrany", fx.board("1:1").header)).toBe(false)
    expect((await readCanvas(root)).doc.boards.length).toBe(5)
  })
})

describe("canvas store: a whole document is written all or nothing", () => {
  const miniBoard = (id: string, name: string, extra: Partial<Board["nodes"][number]>[] = []): Board => ({ header: { id, name, page: "p", x: 0, y: 0 }, nodes: [{ id, type: "FRAME", name, w: 100, h: 100 }, ...extra.map((e, i) => ({ id: `${id}.${i}`, type: "TEXT" as const, name: "t", p: id, ...e }))] as Board["nodes"] })
  const docOf = (boards: Board[]) => ({ ...emptyDocument(), index: { v: 2 as const, pages: [{ id: "p", name: "P", dir: "p" }] }, boards })

  it("an oversized board is skipped and reported; the boards before and after it are written", async () => {
    const huge = miniBoard("2:1", "huge", [{ characters: "x".repeat(CANVAS_LIMITS.fileBytes) }])
    const r = await writeCanvasDocument(root, docOf([miniBoard("1:1", "one"), huge, miniBoard("3:1", "three")]))
    expect(r.boards).toBe(2)
    expect(r.skipped).toEqual([{ id: "2:1", name: "huge", reason: expect.stringContaining("larger than") }])
    expect((await readCanvas(root)).doc.boards.map((b) => b.header.id).sort()).toEqual(["1:1", "3:1"])
    expect((await readdir(canvas())).filter((f) => f.startsWith(".stage"))).toEqual([])
  })

  it("a board on a page that is not in the index is skipped, not written where nothing reads it", async () => {
    const lost = { ...miniBoard("4:1", "lost"), header: { id: "4:1", name: "lost", page: "gone", x: 0, y: 0 } }
    const r = await writeCanvasDocument(root, docOf([miniBoard("1:1", "one"), lost]))
    expect(r.skipped.map((x) => x.id)).toEqual(["4:1"])
  })

  it("replace removes the boards the new file does not have; without it they stay", async () => {
    await writeCanvasDocument(root, docOf([miniBoard("1:1", "a"), miniBoard("1:2", "b")]))
    const merged = await writeCanvasDocument(root, docOf([miniBoard("9:1", "c")]))
    expect(merged.removed).toBe(0)
    expect((await readCanvas(root)).doc.boards.map((b) => b.header.id).sort()).toEqual(["1:1", "1:2", "9:1"])
    const replaced = await writeCanvasDocument(root, docOf([miniBoard("9:1", "c")]), { replace: true })
    expect(replaced.removed).toBe(2)
    expect((await readCanvas(root)).doc.boards.map((b) => b.header.id)).toEqual(["9:1"])
    expect((await readdir(canvas())).filter((f) => f.startsWith(".stage"))).toEqual([])
  })

  it("a write that fails half-way leaves the old canvas as it was and no staging folder", async () => {
    await writeCanvasDocument(root, docOf([miniBoard("1:1", "a"), miniBoard("1:2", "b")]))
    const bad = docOf([miniBoard("9:1", "c")])
    bad.components = { c1: { name: "y".repeat(CANVAS_LIMITS.metaBytes) } }
    await expect(writeCanvasDocument(root, bad, { replace: true })).rejects.toMatchObject({ code: "LIMIT" })
    expect((await readCanvas(root)).doc.boards.map((b) => b.header.id).sort()).toEqual(["1:1", "1:2"])
    expect((await readdir(canvas())).filter((f) => f.startsWith(".stage"))).toEqual([])
  })

  it("a board is saved only under a page of the index whose id its header names", async () => {
    await writeCanvasDocument(root, docOf([miniBoard("1:1", "one")]))
    const text = serializeBoard(miniBoard("1:1", "one"))
    await expect(writeCanvasBoard(root, "nope", text)).rejects.toMatchObject({ code: "INVALID" })
    const wrongPage = serializeBoard({ ...miniBoard("1:1", "one"), header: { id: "1:1", name: "one", page: "other", x: 0, y: 0 } })
    await expect(writeCanvasBoard(root, "p", wrongPage)).rejects.toMatchObject({ code: "INVALID" })
    await expect(writeCanvasBoard(root, "p", text)).resolves.toMatchObject({ path: expect.stringContaining("pages/p/") })
  })

  it("the revision changes with a board file and with nothing else; media come by ref", async () => {
    await writeCanvasDocument(root, docOf([miniBoard("1:1", "one"), miniBoard("1:2", "two")]))
    const a = await canvasRevision(root)
    expect(Object.keys(a.files).filter((k) => k.endsWith(".jsonl")).length).toBe(2)
    expect((await canvasRevision(root)).rev).toBe(a.rev)
    await new Promise((r) => setTimeout(r, 15))
    await writeCanvasBoard(root, "p", serializeBoard(miniBoard("1:2", "two", [{ characters: "changed" }])))
    const b = await canvasRevision(root)
    expect(b.rev).not.toBe(a.rev)
    const changed = Object.keys(b.files).filter((k) => a.files[k] !== b.files[k])
    expect(changed.length).toBe(1)
    expect(changed[0]).toContain("1-2")
    expect(await mediaOfRefs(root, ["media/missing.png", "https://x/y.png"])).toEqual({})
  })
})

describe("canvas media", () => {
  it("stores an image by hash, reads it as a data URL, refuses other refs, and finds what the boards use", async () => {
    const ref = await writeCanvasMedia(root, fixtureImagePng(), "png")
    expect(ref).toMatch(/^media\/[0-9a-f]{16}\.png$/)
    expect(await writeCanvasMedia(root, fixtureImagePng(), ".PNG")).toBe(ref)
    expect(await readCanvasMedia(root, ref)).toMatch(/^data:image\/png;base64,/)
    expect(await readCanvasMedia(root, "media/../../etc/passwd")).toBeNull()
    expect(await readCanvasMedia(root, "https://x/y.png")).toBeNull()
    expect(await readCanvasMedia(root, "media/missing.png")).toBeNull()
    await expect(writeCanvasMedia(root, new Uint8Array(4), "exe")).rejects.toMatchObject({ code: "INVALID" })
    await expect(writeCanvasMedia(root, new Uint8Array(CANVAS_LIMITS.mediaBytes + 1), "png")).rejects.toMatchObject({ code: "LIMIT" })
    const board = { ...fx.board("4:1") }
    board.nodes = board.nodes.map((n) => (n.id === "4:5" ? { ...n, fills: [{ type: "IMAGE" as const, imageRef: ref, scaleMode: "FILL" as const }] } : n))
    expect(Object.keys(await mediaOfBoards(root, [board]))).toEqual([ref])
  })
})
