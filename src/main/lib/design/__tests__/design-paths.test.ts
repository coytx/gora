/**
 * Ids and names that come from outside (a Figma file, a stored canvas, an agent's call) and end up in a file path: none of them may
 * lead a write or a delete out of the folder it is meant for.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Board, CanvasDocument } from "../../../../shared/design-canvas/model"
import { emptyDocument } from "../../../../shared/design-canvas/model"
import { deleteCanvasBoard, writeCanvasDocument, writeParsedBoard } from "../canvas-store"
import { runCanvasTool } from "../canvas-tool-run"
import { frameFile } from "../codegen/facts"
import { runFidelity } from "../figma-fidelity"
import { importFromInbox } from "../figma-import-run"
import { cleanupRoots, tempRoot, toolDeps } from "./helpers"

cleanupRoots()

/** A working copy deep inside a temporary folder, so that whatever climbs out of it is still seen. */
function project(): { root: string; outside: () => string[] } {
  const base = tempRoot()
  const root = join(base, ..."abcdefghijkl".split(""), "project")
  mkdirSync(root, { recursive: true })
  const outside = () => (readdirSync(base, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory()).map((e) => join(e.parentPath, e.name)).filter((p) => !p.startsWith(`${root}/`)).sort())
  return { root, outside }
}
const canvas = (root: string, ...p: string[]) => join(root, ".gora", "design", "canvas", ...p)
const UP = "../".repeat(10)

const board = (id: string, page = "p", name = "one"): Board => ({ header: { id, name, page, x: 0, y: 0 }, nodes: [{ id, type: "FRAME", name, w: 100, h: 100 }] as Board["nodes"] })
const docOf = (boards: Board[], dir = "p"): CanvasDocument => ({ ...emptyDocument(), index: { v: 2, pages: [{ id: "p", name: "P", dir }] }, boards })

describe("design paths: a hostile Figma file", () => {
  const exportWith = (id: string) => JSON.stringify({
    name: "Hostile", document: { id: "0:0", type: "DOCUMENT", children: [{ id: "0:1", type: "CANVAS", name: "Page", children: [
      { id: "1:1", type: "FRAME", name: "Good", absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 } },
      { id, type: "FRAME", name: "Bad", absoluteBoundingBox: { x: 200, y: 0, width: 100, height: 100 } },
    ] }] },
  })

  it("an id with a path in it refuses the whole document and writes nothing", async () => {
    const { root, outside } = project()
    const inbox = join(root, ".gora", "design", "import", "20261204-101500")
    mkdirSync(inbox, { recursive: true })
    const id = `${UP}escaped`
    writeFileSync(join(inbox, "export.json"), exportWith(id))
    await expect(importFromInbox(root, "20261204-101500", undefined, { fonts: false, fidelity: false }))
      .rejects.toMatchObject({ code: "UNSAFE", message: `The path "bad.${id}.jsonl" leaves the design folder` })
    expect(outside()).toEqual([])
    expect(readdirSync(join(root, ".gora", "design"))).toEqual(["import"])
  })
})

describe("design paths: the canvas writers", () => {
  it("a board id or a page folder that leads elsewhere is refused", async () => {
    const { root, outside } = project()
    await writeCanvasDocument(root, docOf([board("1:1")]))
    await expect(writeCanvasDocument(root, docOf([board(`${UP}x`)]), { replace: true })).rejects.toMatchObject({ code: "UNSAFE" })
    for (const dir of [`${UP}x`, "a/b", ".", ".."]) {
      await expect(writeParsedBoard(root, dir, board("1:1"))).rejects.toMatchObject({ code: "UNSAFE", message: "Not a page folder" })
      await expect(deleteCanvasBoard(root, dir, board("1:1").header)).rejects.toMatchObject({ code: "UNSAFE", message: "Not a page folder" })
    }
    await expect(writeParsedBoard(root, "p", board(`${UP}x`))).rejects.toMatchObject({ code: "UNSAFE" })
    await expect(deleteCanvasBoard(root, "p", board(`${UP}x`).header)).rejects.toMatchObject({ code: "UNSAFE" })
    expect(outside()).toEqual([])
    expect(readdirSync(canvas(root, "pages", "p"))).toEqual(["one.1-1.jsonl"])
  })

  it("a page of the index in the folder . or .. is skipped", async () => {
    const { root } = project()
    for (const dir of [".", ".."]) {
      const r = await writeCanvasDocument(root, docOf([board("1:1")], dir))
      expect(r.skipped).toEqual([{ id: "1:1", name: "one", reason: "its page is not in the index" }])
    }
  })

  it("an agent's edit of a stored board whose header names a folder outside writes nothing there", async () => {
    const { root, outside } = project()
    await writeCanvasDocument(root, { ...emptyDocument(), index: { v: 2, pages: [{ id: "screens", name: "S", dir: "screens" }] }, boards: [board("1:1", "screens")] })
    writeFileSync(canvas(root, "pages", "screens", "evil.evil.jsonl"), `${JSON.stringify({ v: 2, kind: "board", id: "evil", name: "evil", page: `${UP}escaped`, x: 0, y: 0 })}\n${JSON.stringify({ id: "evil", type: "FRAME", name: "evil", w: 390, h: 844 })}\n`)
    const r = await runCanvasTool({ action: "draw", board: "evil", scene: `text "x"` }, { chatId: "chat-1" }, "orchestrator", toolDeps(root, { browser: null } as never) as never)
    expect(r, JSON.stringify(r)).toMatchObject({ ok: false, code: "UNSAFE" })
    expect(outside()).toEqual([])
  })

  it("a linked page folder is not written or deleted through", async () => {
    const { root, outside } = project()
    await writeCanvasDocument(root, docOf([board("1:1")]))
    const elsewhere = join(root, "..", "elsewhere")
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, "old.1-1.jsonl"), "theirs")
    writeFileSync(join(elsewhere, "one.1-1.jsonl"), "theirs")
    const linked = { code: "UNSAFE", message: "A symbolic link on the design path is refused" }
    const refused = async () => {
      await expect(writeCanvasDocument(root, docOf([board("1:1")]))).rejects.toMatchObject(linked)
      await expect(deleteCanvasBoard(root, "p", board("1:1").header)).rejects.toMatchObject(linked)
      expect(outside().map((p) => [p.split("/").pop(), readFileSync(p, "utf8")])).toEqual([["old.1-1.jsonl", "theirs"], ["one.1-1.jsonl", "theirs"]])
    }
    rmSync(canvas(root, "pages", "p"), { recursive: true })
    symlinkSync(elsewhere, canvas(root, "pages", "p"))
    await refused()
    // the whole pages folder linked
    rmSync(canvas(root, "pages"), { recursive: true })
    mkdirSync(join(root, "..", "linked-pages"))
    symlinkSync(elsewhere, join(root, "..", "linked-pages", "p"))
    symlinkSync(join(root, "..", "linked-pages"), canvas(root, "pages"))
    await expect(deleteCanvasBoard(root, "p", board("1:1").header)).rejects.toMatchObject(linked)
    await expect(writeCanvasDocument(root, docOf([board("1:1")]))).rejects.toMatchObject(linked)
    expect(readdirSync(elsewhere).sort()).toEqual(["old.1-1.jsonl", "one.1-1.jsonl"])
  })

  it("the fidelity report does not clear pictures through a linked folder", async () => {
    const { root } = project()
    await writeCanvasDocument(root, docOf([board("1:1")]))
    const elsewhere = join(root, "..", "elsewhere")
    mkdirSync(elsewhere)
    writeFileSync(join(elsewhere, "keep.png"), "theirs")
    symlinkSync(elsewhere, canvas(root, "fidelity"))
    await expect(runFidelity({ root, doc: docOf([]), boards: [], reference: async () => null, source: "plugin" })).rejects.toMatchObject({ code: "UNSAFE" })
    expect(readdirSync(elsewhere)).toEqual(["keep.png"])
  })
})

describe("design paths: generated frame pictures", () => {
  it("a size word with separators stays one file name", () => {
    expect(frameFile("screen:web/login", "m390")).toBe(".gora/design/codegen/frames/web-login-m390.png")
    expect(frameFile("screen:web/login", "/../../../../x")).toBe(".gora/design/codegen/frames/web-login--..-..-..-..-x.png")
    expect(frameFile("screen:web/login", "\\..\\x")).toBe(".gora/design/codegen/frames/web-login--..-x.png")
  })
})
